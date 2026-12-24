//! In-memory filesystem. Files are inodes, so an open file survives being unlinked.
//!
//! Path lookup never goes above the directory it started from. There are no symlinks yet; adding
//! them means every lookup has to re-check that rule after following one.

use std::collections::BTreeMap;

use crate::errno::{Errno, Result};

pub type Ino = u64;
pub const ROOT: Ino = 1;
const MAX_NAME: usize = 255;
/// Charged against the quota per inode so millions of empty files can't exhaust kernel memory.
const NODE_COST: u64 = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileType {
    File,
    Dir,
}

#[derive(Clone, Copy, Debug)]
pub struct Stat {
    pub ino: Ino,
    pub file_type: FileType,
    pub nlink: u32,
    pub size: u64,
    pub atim: u64,
    pub mtim: u64,
    pub ctim: u64,
}

#[derive(Clone, Copy, Default)]
pub struct OpenOptions {
    pub create: bool,
    pub directory: bool,
    pub exclusive: bool,
    pub truncate: bool,
}

pub struct DirEntry {
    /// Pass back to `read_dir` to continue after this entry. Stays valid if others are removed.
    pub cookie: u64,
    pub ino: Ino,
    pub file_type: FileType,
    pub name: String,
}

#[derive(Default)]
struct Dir {
    by_name: BTreeMap<String, (Ino, u64)>,
    by_cookie: BTreeMap<u64, String>,
    last_cookie: u64,
}

impl Dir {
    fn insert(&mut self, name: String, ino: Ino) {
        self.last_cookie += 1;
        self.by_cookie.insert(self.last_cookie, name.clone());
        self.by_name.insert(name, (ino, self.last_cookie));
    }

    fn remove(&mut self, name: &str) {
        if let Some((_, cookie)) = self.by_name.remove(name) {
            self.by_cookie.remove(&cookie);
        }
    }
}

enum Kind {
    File(Vec<u8>),
    Dir(Dir),
}

struct Node {
    kind: Kind,
    /// False once unlinked. The inode is freed when it is also no longer open.
    linked: bool,
    open: u32,
    atim: u64,
    mtim: u64,
    ctim: u64,
}

/// Where a path leads. `slot` is `None` when the path names a directory without naming its entry
/// (`.` or `a/..`); `ino` is `None` when the last component does not exist.
struct Target {
    slot: Option<(Ino, String)>,
    ino: Option<Ino>,
    trailing_slash: bool,
}

pub struct Vfs {
    nodes: BTreeMap<Ino, Node>,
    next_ino: Ino,
    used: u64,
    quota: u64,
    /// Nanoseconds since the Unix epoch, set by the host before each call.
    pub now: u64,
}

impl Vfs {
    pub fn new(quota: u64) -> Self {
        let mut vfs = Self { nodes: BTreeMap::new(), next_ino: ROOT, used: 0, quota, now: 0 };
        vfs.insert_node(Kind::Dir(Dir::default()));
        vfs
    }

    pub fn used(&self) -> u64 {
        self.used
    }

    // --- lookup -----------------------------------------------------------------------------

    fn node(&self, ino: Ino) -> Result<&Node> {
        self.nodes.get(&ino).ok_or(Errno::BadF)
    }

    fn node_mut(&mut self, ino: Ino) -> Result<&mut Node> {
        self.nodes.get_mut(&ino).ok_or(Errno::BadF)
    }

    fn dir(&self, ino: Ino) -> Result<&Dir> {
        match &self.node(ino)?.kind {
            Kind::Dir(dir) => Ok(dir),
            Kind::File(_) => Err(Errno::NotDir),
        }
    }

    fn dir_mut(&mut self, ino: Ino) -> Result<&mut Dir> {
        match &mut self.node_mut(ino)?.kind {
            Kind::Dir(dir) => Ok(dir),
            Kind::File(_) => Err(Errno::NotDir),
        }
    }

    fn file_type(&self, ino: Ino) -> Result<FileType> {
        Ok(match self.node(ino)?.kind {
            Kind::File(_) => FileType::File,
            Kind::Dir(_) => FileType::Dir,
        })
    }

    fn resolve(&self, base: Ino, path: &str) -> Result<Target> {
        if path.is_empty() {
            return Err(Errno::NoEnt);
        }
        if path.starts_with('/') {
            return Err(Errno::NotCapable);
        }
        if path.contains('\0') {
            return Err(Errno::Inval);
        }
        self.dir(base)?;
        let mut stack = vec![base];
        let mut parts = path.split('/').filter(|part| !part.is_empty()).peekable();
        while let Some(part) = parts.next() {
            let current = *stack.last().expect("stack always holds the base directory");
            match part {
                "." => {}
                ".." => {
                    stack.pop();
                    if stack.is_empty() {
                        return Err(Errno::NotCapable);
                    }
                }
                name => {
                    if name.len() > MAX_NAME {
                        return Err(Errno::NameTooLong);
                    }
                    let found = self.dir(current)?.by_name.get(name).map(|(ino, _)| *ino);
                    if parts.peek().is_none() {
                        return Ok(Target {
                            slot: Some((current, name.to_owned())),
                            ino: found,
                            trailing_slash: path.ends_with('/'),
                        });
                    }
                    let next = found.ok_or(Errno::NoEnt)?;
                    self.dir(next)?;
                    stack.push(next);
                }
            }
        }
        Ok(Target { slot: None, ino: stack.last().copied(), trailing_slash: false })
    }

    fn existing(&self, base: Ino, path: &str) -> Result<Ino> {
        let target = self.resolve(base, path)?;
        let ino = target.ino.ok_or(Errno::NoEnt)?;
        if target.trailing_slash {
            self.dir(ino)?;
        }
        Ok(ino)
    }

    // --- allocation -------------------------------------------------------------------------

    fn charge(&self, extra: u64) -> Result<()> {
        match self.used.checked_add(extra) {
            Some(total) if total <= self.quota => Ok(()),
            _ => Err(Errno::NoSpc),
        }
    }

    fn insert_node(&mut self, kind: Kind) -> Ino {
        let ino = self.next_ino;
        self.next_ino += 1;
        self.used += NODE_COST;
        let now = self.now;
        self.nodes
            .insert(ino, Node { kind, linked: true, open: 0, atim: now, mtim: now, ctim: now });
        ino
    }

    fn link_new(&mut self, parent: Ino, name: String, kind: Kind) -> Result<Ino> {
        if !self.node(parent)?.linked {
            return Err(Errno::NoEnt);
        }
        self.charge(NODE_COST)?;
        let ino = self.insert_node(kind);
        self.attach(parent, name, ino)?;
        Ok(ino)
    }

    fn attach(&mut self, parent: Ino, name: String, ino: Ino) -> Result<()> {
        self.dir_mut(parent)?.insert(name, ino);
        self.touch(parent)
    }

    fn detach(&mut self, parent: Ino, name: &str) -> Result<()> {
        self.dir_mut(parent)?.remove(name);
        self.touch(parent)
    }

    fn touch(&mut self, ino: Ino) -> Result<()> {
        let now = self.now;
        let node = self.node_mut(ino)?;
        node.mtim = now;
        node.ctim = now;
        Ok(())
    }

    fn unlink_node(&mut self, ino: Ino) {
        if let Some(node) = self.nodes.get_mut(&ino) {
            node.linked = false;
        }
        self.collect(ino);
    }

    fn collect(&mut self, ino: Ino) {
        let Some(node) = self.nodes.get(&ino) else { return };
        if node.linked || node.open > 0 {
            return;
        }
        let size = match &node.kind {
            Kind::File(data) => data.len() as u64,
            Kind::Dir(_) => 0,
        };
        self.used -= NODE_COST + size;
        self.nodes.remove(&ino);
    }

    // --- open files -------------------------------------------------------------------------

    /// Opens a path and holds a reference that `release` gives back.
    pub fn open(&mut self, base: Ino, path: &str, options: OpenOptions) -> Result<(Ino, FileType)> {
        let target = self.resolve(base, path)?;
        let ino = match (target.ino, target.slot) {
            (Some(_), _) if options.create && options.exclusive => return Err(Errno::Exist),
            (Some(ino), _) => ino,
            (None, Some((parent, name))) if options.create => {
                if options.directory || target.trailing_slash {
                    return Err(Errno::Inval);
                }
                self.link_new(parent, name, Kind::File(Vec::new()))?
            }
            _ => return Err(Errno::NoEnt),
        };
        let file_type = self.file_type(ino)?;
        if (options.directory || target.trailing_slash) && file_type != FileType::Dir {
            return Err(Errno::NotDir);
        }
        if options.truncate {
            self.set_len(ino, 0)?;
        }
        self.retain(ino)?;
        Ok((ino, file_type))
    }

    pub fn retain(&mut self, ino: Ino) -> Result<()> {
        self.node_mut(ino)?.open += 1;
        Ok(())
    }

    pub fn release(&mut self, ino: Ino) {
        if let Some(node) = self.nodes.get_mut(&ino) {
            node.open -= 1;
        }
        self.collect(ino);
    }

    pub fn read_at(&mut self, ino: Ino, offset: u64, max: usize) -> Result<Vec<u8>> {
        let now = self.now;
        let node = self.node_mut(ino)?;
        let Kind::File(data) = &node.kind else { return Err(Errno::IsDir) };
        let start = usize::try_from(offset).unwrap_or(usize::MAX).min(data.len());
        let end = start.saturating_add(max).min(data.len());
        let out = data[start..end].to_vec();
        node.atim = now;
        Ok(out)
    }

    pub fn write_at(&mut self, ino: Ino, offset: u64, bytes: &[u8]) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        let end = offset.checked_add(bytes.len() as u64).ok_or(Errno::FBig)?;
        if end > self.size(ino)? {
            self.set_len(ino, end)?;
        }
        let Kind::File(data) = &mut self.node_mut(ino)?.kind else { return Err(Errno::IsDir) };
        data[offset as usize..end as usize].copy_from_slice(bytes);
        self.touch(ino)
    }

    pub fn size(&self, ino: Ino) -> Result<u64> {
        match &self.node(ino)?.kind {
            Kind::File(data) => Ok(data.len() as u64),
            Kind::Dir(_) => Err(Errno::IsDir),
        }
    }

    pub fn set_len(&mut self, ino: Ino, len: u64) -> Result<()> {
        let old = self.size(ino)?;
        // The quota is checked before allocating, so a huge offset can't take the kernel down.
        self.charge(len.saturating_sub(old))?;
        let new_len = usize::try_from(len).map_err(|_| Errno::FBig)?;
        let Kind::File(data) = &mut self.node_mut(ino)?.kind else { return Err(Errno::IsDir) };
        if new_len > data.len() {
            data.try_reserve(new_len - data.len()).map_err(|_| Errno::NoMem)?;
        }
        data.resize(new_len, 0);
        self.used = self.used - old + len;
        self.touch(ino)
    }

    // --- metadata ---------------------------------------------------------------------------

    pub fn stat(&self, ino: Ino) -> Result<Stat> {
        let node = self.node(ino)?;
        let (file_type, size) = match &node.kind {
            Kind::File(data) => (FileType::File, data.len() as u64),
            Kind::Dir(_) => (FileType::Dir, 0),
        };
        Ok(Stat {
            ino,
            file_type,
            nlink: node.linked.into(),
            size,
            atim: node.atim,
            mtim: node.mtim,
            ctim: node.ctim,
        })
    }

    pub fn stat_path(&self, base: Ino, path: &str) -> Result<Stat> {
        self.stat(self.existing(base, path)?)
    }

    pub fn set_times(&mut self, ino: Ino, atim: Option<u64>, mtim: Option<u64>) -> Result<()> {
        let now = self.now;
        let node = self.node_mut(ino)?;
        node.atim = atim.unwrap_or(node.atim);
        node.mtim = mtim.unwrap_or(node.mtim);
        node.ctim = now;
        Ok(())
    }

    pub fn set_times_path(
        &mut self,
        base: Ino,
        path: &str,
        atim: Option<u64>,
        mtim: Option<u64>,
    ) -> Result<()> {
        let ino = self.existing(base, path)?;
        self.set_times(ino, atim, mtim)
    }

    // --- directories ------------------------------------------------------------------------

    /// Entries after `cookie` (0 for the start), without `.` and `..`.
    pub fn read_dir(&self, ino: Ino, cookie: u64) -> Result<impl Iterator<Item = DirEntry> + '_> {
        let dir = self.dir(ino)?;
        let after = (std::ops::Bound::Excluded(cookie), std::ops::Bound::Unbounded);
        Ok(dir.by_cookie.range(after).filter_map(move |(&cookie, name)| {
            let (ino, _) = *dir.by_name.get(name)?;
            let file_type = self.file_type(ino).ok()?;
            Some(DirEntry { cookie, ino, file_type, name: name.clone() })
        }))
    }

    pub fn mkdir(&mut self, base: Ino, path: &str) -> Result<Ino> {
        let target = self.resolve(base, path)?;
        match (target.ino, target.slot) {
            (None, Some((parent, name))) => self.link_new(parent, name, Kind::Dir(Dir::default())),
            _ => Err(Errno::Exist),
        }
    }

    pub fn rmdir(&mut self, base: Ino, path: &str) -> Result<()> {
        let target = self.resolve(base, path)?;
        let ino = target.ino.ok_or(Errno::NoEnt)?;
        let (parent, name) = target.slot.ok_or(Errno::Inval)?;
        if !self.dir(ino)?.by_name.is_empty() {
            return Err(Errno::NotEmpty);
        }
        self.detach(parent, &name)?;
        self.unlink_node(ino);
        Ok(())
    }

    pub fn unlink(&mut self, base: Ino, path: &str) -> Result<()> {
        let target = self.resolve(base, path)?;
        let ino = target.ino.ok_or(Errno::NoEnt)?;
        if self.file_type(ino)? == FileType::Dir {
            return Err(Errno::IsDir);
        }
        if target.trailing_slash {
            return Err(Errno::NotDir);
        }
        let (parent, name) = target.slot.ok_or(Errno::Inval)?;
        self.detach(parent, &name)?;
        self.unlink_node(ino);
        Ok(())
    }

    pub fn rename(&mut self, from: Ino, old: &str, to: Ino, new: &str) -> Result<()> {
        let source = self.resolve(from, old)?;
        let dest = self.resolve(to, new)?;
        let ino = source.ino.ok_or(Errno::NoEnt)?;
        let (old_parent, old_name) = source.slot.ok_or(Errno::Inval)?;
        let (new_parent, new_name) = dest.slot.ok_or(Errno::Inval)?;
        if dest.ino == Some(ino) {
            return Ok(());
        }
        let is_dir = self.file_type(ino)? == FileType::Dir;
        if !is_dir && (source.trailing_slash || dest.trailing_slash) {
            return Err(Errno::NotDir);
        }
        if is_dir && self.contains(ino, new_parent) {
            return Err(Errno::Inval);
        }
        if !self.node(new_parent)?.linked {
            return Err(Errno::NoEnt);
        }
        if let Some(replaced) = dest.ino {
            match (is_dir, self.file_type(replaced)?) {
                (true, FileType::File) => return Err(Errno::NotDir),
                (false, FileType::Dir) => return Err(Errno::IsDir),
                (true, FileType::Dir) if !self.dir(replaced)?.by_name.is_empty() => {
                    return Err(Errno::NotEmpty);
                }
                _ => {}
            }
            self.detach(new_parent, &new_name)?;
            self.unlink_node(replaced);
        }
        self.detach(old_parent, &old_name)?;
        self.attach(new_parent, new_name, ino)
    }

    /// Whether `needle` is `root` or lives below it.
    fn contains(&self, root: Ino, needle: Ino) -> bool {
        let mut todo = vec![root];
        while let Some(ino) = todo.pop() {
            if ino == needle {
                return true;
            }
            if let Ok(dir) = self.dir(ino) {
                todo.extend(dir.by_name.values().map(|(child, _)| *child));
            }
        }
        false
    }

    // --- whole files, for the host ----------------------------------------------------------

    pub fn mkdir_all(&mut self, path: &str) -> Result<()> {
        let mut prefix = String::new();
        for part in path.split('/').filter(|part| !part.is_empty()) {
            prefix.push_str(part);
            match self.mkdir(ROOT, &prefix) {
                Ok(_) => {}
                Err(Errno::Exist) => {
                    let ino = self.existing(ROOT, &prefix)?;
                    self.dir(ino)?;
                }
                Err(error) => return Err(error),
            }
            prefix.push('/');
        }
        Ok(())
    }

    /// Creates or replaces a file, creating parent directories.
    pub fn write_file(&mut self, path: &str, bytes: &[u8]) -> Result<()> {
        let path = path.trim_start_matches('/');
        if let Some((parent, _)) = path.rsplit_once('/') {
            self.mkdir_all(parent)?;
        }
        if path.is_empty() {
            return Err(Errno::IsDir);
        }
        let options = OpenOptions { create: true, truncate: true, ..OpenOptions::default() };
        let (ino, _) = self.open(ROOT, path, options)?;
        let result = self.write_at(ino, 0, bytes);
        self.release(ino);
        result
    }

    /// Depth-first OPFS image. Store each name once to bound size even for deep trees.
    pub fn snapshot(&self) -> Result<Vec<u8>> {
        let mut out = 1u32.to_le_bytes().to_vec();
        let mut dirs = vec![self.read_dir(ROOT, 0)?];
        while let Some(dir) = dirs.last_mut() {
            if let Some(entry) = dir.next() {
                out.extend((entry.name.len() as u32).to_le_bytes());
                out.extend(entry.name.as_bytes());
                match &self.nodes.get(&entry.ino).ok_or(Errno::NoEnt)?.kind {
                    Kind::File(data) => {
                        out.extend((data.len() as u32).to_le_bytes());
                        out.extend(data);
                    }
                    Kind::Dir(_) => {
                        out.extend(u32::MAX.to_le_bytes());
                        dirs.push(self.read_dir(entry.ino, 0)?);
                    }
                }
            } else {
                dirs.pop();
                if !dirs.is_empty() {
                    out.extend(0u32.to_le_bytes());
                }
            }
        }
        Ok(out)
    }

    pub fn read_file(&mut self, path: &str) -> Result<Vec<u8>> {
        let ino = match path.trim_start_matches('/') {
            "" => ROOT,
            path => self.existing(ROOT, path)?,
        };
        self.read_at(ino, 0, usize::MAX)
    }
}
