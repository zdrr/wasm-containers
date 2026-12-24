//! WASI preview 1 semantics on top of the filesystem, pipes and descriptor tables.
//! See [the wire format](crate::abi) for the argument order of each operation.

use crate::abi::{MAX_DATA, Op, Reply, Request};
use crate::errno::{Errno, Result};
use crate::pipe::{End, Io};
use crate::process::{Fd, Pid, Process, narrow};
use crate::vfs::{FileType, Ino, OpenOptions, Stat};
use crate::{Kernel, Outcome};

const RIGHT_READ: u64 = 1 << 1;
const RIGHT_SEEK: u64 = 1 << 2;
const RIGHT_TELL: u64 = 1 << 5;
const RIGHT_WRITE: u64 = 1 << 6;
const RIGHTS_ALL: u64 = (1 << 30) - 1;

const FILETYPE_UNKNOWN: u8 = 0;
const FILETYPE_DIRECTORY: u8 = 3;
const FILETYPE_REGULAR: u8 = 4;

const FDFLAG_APPEND: u64 = 1;

impl Kernel {
    pub fn dispatch(&mut self, pid: Pid, message: &[u8]) -> Outcome {
        match self.run(pid, message) {
            Ok(Io::Ready(reply)) => Outcome::Done(reply),
            Ok(Io::Pending) => Outcome::Blocked,
            Err(errno) => Outcome::Done(Reply::err(errno)),
        }
    }

    /// Bind one child descriptor to a pipe or file. The host checks parentage.
    pub fn bind_stdio(&mut self, parent: Pid, fd: u32, child: Pid, to: u32) -> Result<()> {
        if to > 2 {
            return Err(Errno::BadF);
        }
        let handle = self.process(parent)?.fd(fd.into())?.clone();
        self.process(child)?;
        match handle {
            Fd::Pipe { id, end } => self.pipes.retain(id, end)?,
            Fd::File { ino, .. } => self.vfs.retain(ino)?,
            Fd::Dir { .. } => return Err(Errno::BadF),
        }
        if let Some(old) = self.process_mut(child)?.fds.insert(to, handle) {
            self.drop_fd(old);
        }
        self.host_close(child, to);
        Ok(())
    }

    fn process(&self, pid: Pid) -> Result<&Process> {
        self.processes.get(&pid).ok_or(Errno::Srch)
    }

    fn process_mut(&mut self, pid: Pid) -> Result<&mut Process> {
        self.processes.get_mut(&pid).ok_or(Errno::Srch)
    }

    fn run(&mut self, pid: Pid, message: &[u8]) -> Result<Io<Reply>> {
        let Request { op, args, data } = Request::decode(message).ok_or(Errno::Inval)?;
        let op = Op::from_u32(op).ok_or(Errno::NoSys)?;
        // Only reads and writes can wait; everything else finishes immediately.
        let reply = match op {
            Op::Pipe => {
                if args != [0; 6] || !data.is_empty() {
                    return Err(Errno::Inval);
                }
                if self.process(pid)?.fds.len() + 2 > crate::process::MAX_FDS {
                    return Err(Errno::MFile);
                }
                let id = self.pipes.create();
                let p = self.process_mut(pid)?;
                let r = p.insert_fd(Fd::Pipe { id, end: End::Read });
                let w = p.insert_fd(Fd::Pipe { id, end: End::Write });
                Reply::val(u64::from(r) | (u64::from(w) << 32))
            }
            Op::Poll => {
                if !matches!(args[1], 1 | 2) {
                    return Err(Errno::Inval);
                }
                let mode = if args[1] == 1 { End::Read } else { End::Write };
                let (available, hangup) = match self.process(pid)?.fd(args[0])? {
                    Fd::Pipe { id, end } if *end == mode => self.pipes.readiness(*id, *end)?,
                    Fd::File { ino, offset, read: true, .. } if mode == End::Read => {
                        let bytes = self.vfs.size(*ino)?.saturating_sub(*offset);
                        (bytes as usize, bytes == 0)
                    }
                    Fd::File { write: true, .. } if mode == End::Write => (MAX_DATA, false),
                    _ => return Err(Errno::BadF),
                };
                Reply::val(available as u64 | (u64::from(hangup) << 32))
            }
            Op::FdRead | Op::FdWrite => {
                let io = if op == Op::FdRead {
                    self.fd_read(pid, args[0], clamp(args[1]))?
                } else {
                    self.fd_write(pid, args[0], data)?
                };
                if args[2] == 1 && io == Io::Pending {
                    return Err(Errno::Again);
                }
                return Ok(io);
            }
            Op::FdPread => {
                let ino = self.file(pid, args[0], End::Read)?;
                Reply::data(self.vfs.read_at(ino, args[2], clamp(args[1]))?)
            }
            Op::FdPwrite => {
                let ino = self.file(pid, args[0], End::Write)?;
                self.vfs.write_at(ino, args[1], data)?;
                Reply::val(data.len() as u64)
            }
            Op::FdSeek => self.fd_seek(pid, args[0], args[1] as i64, args[2])?,
            Op::FdClose => {
                let fd = narrow(args[0])?;
                let fd = self.process_mut(pid)?.fds.remove(&fd).ok_or(Errno::BadF)?;
                self.drop_fd(fd);
                Reply::default()
            }
            Op::FdFdstatGet => Reply::data(fdstat(self.process(pid)?.fd(args[0])?)),
            Op::FdFdstatSetFlags => {
                match self.process_mut(pid)?.fd_mut(args[0])? {
                    Fd::File { append, .. } => *append = args[1] & FDFLAG_APPEND != 0,
                    _ if args[1] == 0 => {}
                    _ => return Err(Errno::NotSup),
                }
                Reply::default()
            }
            Op::FdFilestatGet => match self.process(pid)?.fd(args[0])? {
                Fd::File { ino, .. } | Fd::Dir { ino, .. } => {
                    Reply::data(filestat(&self.vfs.stat(*ino)?))
                }
                Fd::Pipe { .. } => Reply::data(vec![0; 64]),
            },
            Op::FdFilestatSetSize => {
                let ino = self.file(pid, args[0], End::Write)?;
                self.vfs.set_len(ino, args[1])?;
                Reply::default()
            }
            Op::FdFilestatSetTimes => {
                let ino = match self.process(pid)?.fd(args[0])? {
                    Fd::File { ino, .. } | Fd::Dir { ino, .. } => *ino,
                    Fd::Pipe { .. } => return Err(Errno::Inval),
                };
                let (atim, mtim) = self.times(args[1], args[2], args[3])?;
                self.vfs.set_times(ino, atim, mtim)?;
                Reply::default()
            }
            Op::FdPrestat => match self.process(pid)?.fd(args[0])? {
                Fd::Dir { preopen: Some(name), .. } => Reply::data(name.as_bytes().to_vec()),
                _ => return Err(Errno::BadF),
            },
            Op::FdReaddir => self.fd_readdir(pid, args[0], clamp(args[1]), args[2])?,
            Op::FdRenumber => {
                let (from, to) = (narrow(args[0])?, narrow(args[1])?);
                let process = self.process_mut(pid)?;
                if !process.fds.contains_key(&from) || !process.fds.contains_key(&to) {
                    return Err(Errno::BadF);
                }
                if from != to {
                    let moved = process.fds.remove(&from).expect("checked above");
                    let replaced = process.fds.insert(to, moved).expect("checked above");
                    self.drop_fd(replaced);
                }
                Reply::default()
            }
            Op::FdSync => {
                self.process(pid)?.fd(args[0])?;
                Reply::default()
            }
            Op::FdAllocate => {
                let ino = self.file(pid, args[0], End::Write)?;
                let end = args[1].checked_add(args[2]).ok_or(Errno::FBig)?;
                if end > self.vfs.size(ino)? {
                    self.vfs.set_len(ino, end)?;
                }
                Reply::default()
            }
            Op::PathOpen => self.path_open(pid, args, data)?,
            Op::PathCreateDirectory => {
                let dir = self.process(pid)?.dir(args[0])?;
                self.vfs.mkdir(dir, utf8(data)?)?;
                Reply::default()
            }
            Op::PathRemoveDirectory => {
                let dir = self.process(pid)?.dir(args[0])?;
                self.vfs.rmdir(dir, utf8(data)?)?;
                Reply::default()
            }
            Op::PathUnlinkFile => {
                let dir = self.process(pid)?.dir(args[0])?;
                self.vfs.unlink(dir, utf8(data)?)?;
                Reply::default()
            }
            Op::PathRename => {
                let process = self.process(pid)?;
                let (from, to) = (process.dir(args[0])?, process.dir(args[1])?);
                let split = usize::try_from(args[2]).map_err(|_| Errno::Inval)?;
                let (old, new) = data.split_at_checked(split).ok_or(Errno::Inval)?;
                self.vfs.rename(from, utf8(old)?, to, utf8(new)?)?;
                Reply::default()
            }
            Op::PathFilestatGet => {
                let dir = self.process(pid)?.dir(args[0])?;
                Reply::data(filestat(&self.vfs.stat_path(dir, utf8(data)?)?))
            }
            Op::PathFilestatSetTimes => {
                let dir = self.process(pid)?.dir(args[0])?;
                let (atim, mtim) = self.times(args[1], args[2], args[3])?;
                self.vfs.set_times_path(dir, utf8(data)?, atim, mtim)?;
                Reply::default()
            }
        };
        Ok(Io::Ready(reply))
    }

    /// The inode behind a descriptor that must be a file opened for `access`.
    fn file(&self, pid: Pid, fd: u64, access: End) -> Result<Ino> {
        match self.process(pid)?.fd(fd)? {
            Fd::File { ino, read, write, .. } => {
                if if access == End::Read { *read } else { *write } {
                    Ok(*ino)
                } else {
                    Err(Errno::BadF)
                }
            }
            Fd::Dir { .. } => Err(Errno::IsDir),
            Fd::Pipe { .. } => Err(Errno::SPipe),
        }
    }

    fn fd_read(&mut self, pid: Pid, fd: u64, max: usize) -> Result<Io<Reply>> {
        let process = self.processes.get_mut(&pid).ok_or(Errno::Srch)?;
        match process.fd_mut(fd)? {
            Fd::File { ino, offset, read: true, .. } => {
                let data = self.vfs.read_at(*ino, *offset, max)?;
                *offset += data.len() as u64;
                Ok(Io::Ready(Reply::data(data)))
            }
            Fd::Pipe { id, end: End::Read } => Ok(match self.pipes.read(*id, max)? {
                Io::Ready(data) => Io::Ready(Reply::data(data)),
                Io::Pending => Io::Pending,
            }),
            Fd::Dir { .. } => Err(Errno::IsDir),
            _ => Err(Errno::BadF),
        }
    }

    fn fd_write(&mut self, pid: Pid, fd: u64, data: &[u8]) -> Result<Io<Reply>> {
        let process = self.processes.get_mut(&pid).ok_or(Errno::Srch)?;
        match process.fd_mut(fd)? {
            Fd::File { ino, offset, append, write: true, .. } => {
                let at = if *append { self.vfs.size(*ino)? } else { *offset };
                self.vfs.write_at(*ino, at, data)?;
                *offset = at + data.len() as u64;
                Ok(Io::Ready(Reply::val(data.len() as u64)))
            }
            Fd::Pipe { id, end: End::Write } => Ok(match self.pipes.write(*id, data)? {
                Io::Ready(n) => Io::Ready(Reply::val(n as u64)),
                Io::Pending => Io::Pending,
            }),
            Fd::Dir { .. } => Err(Errno::IsDir),
            _ => Err(Errno::BadF),
        }
    }

    fn fd_seek(&mut self, pid: Pid, fd: u64, delta: i64, whence: u64) -> Result<Reply> {
        let process = self.processes.get_mut(&pid).ok_or(Errno::Srch)?;
        let Fd::File { ino, offset, .. } = process.fd_mut(fd)? else {
            return Err(Errno::SPipe);
        };
        let base = match whence {
            0 => 0,
            1 => *offset,
            2 => self.vfs.size(*ino)?,
            _ => return Err(Errno::Inval),
        };
        *offset = base.checked_add_signed(delta).ok_or(Errno::Inval)?;
        Ok(Reply::val(*offset))
    }

    fn fd_readdir(&mut self, pid: Pid, fd: u64, max: usize, cookie: u64) -> Result<Reply> {
        let dir = self.process(pid)?.dir(fd)?;
        let mut out = Vec::new();
        for entry in self.vfs.read_dir(dir, cookie)? {
            if out.len() >= max {
                break;
            }
            out.extend_from_slice(&entry.cookie.to_le_bytes());
            out.extend_from_slice(&entry.ino.to_le_bytes());
            out.extend_from_slice(&(entry.name.len() as u32).to_le_bytes());
            out.extend_from_slice(&[filetype(entry.file_type), 0, 0, 0]);
            out.extend_from_slice(entry.name.as_bytes());
        }
        // A full buffer tells the guest to come back, so the last entry may be cut short.
        out.truncate(max);
        Ok(Reply::data(out))
    }

    fn path_open(&mut self, pid: Pid, args: [u64; 6], path: &[u8]) -> Result<Reply> {
        let [dir, oflags, rights, fdflags, ..] = args;
        let process = self.process(pid)?;
        let dir = process.dir(dir)?;
        if !process.has_free_fd() {
            return Err(Errno::MFile);
        }
        let options = OpenOptions {
            create: oflags & 1 != 0,
            directory: oflags & 2 != 0,
            exclusive: oflags & 4 != 0,
            truncate: oflags & 8 != 0,
        };
        let (ino, file_type) = self.vfs.open(dir, utf8(path)?, options)?;
        let fd = match file_type {
            FileType::Dir => Fd::Dir { ino, preopen: None },
            FileType::File => Fd::File {
                ino,
                offset: 0,
                append: fdflags & FDFLAG_APPEND != 0,
                read: rights & RIGHT_READ != 0,
                write: rights & RIGHT_WRITE != 0,
            },
        };
        Ok(Reply::val(self.process_mut(pid)?.insert_fd(fd).into()))
    }

    fn times(&self, atim: u64, mtim: u64, flags: u64) -> Result<(Option<u64>, Option<u64>)> {
        let pick = |value, set: u64, now: u64| match (flags & set != 0, flags & now != 0) {
            (true, true) => Err(Errno::Inval),
            (true, false) => Ok(Some(value)),
            (false, true) => Ok(Some(self.vfs.now)),
            (false, false) => Ok(None),
        };
        Ok((pick(atim, 1, 2)?, pick(mtim, 4, 8)?))
    }
}

fn clamp(max: u64) -> usize {
    max.min(MAX_DATA as u64) as usize
}

fn utf8(bytes: &[u8]) -> Result<&str> {
    std::str::from_utf8(bytes).map_err(|_| Errno::IlSeq)
}

fn filetype(file_type: FileType) -> u8 {
    match file_type {
        FileType::File => FILETYPE_REGULAR,
        FileType::Dir => FILETYPE_DIRECTORY,
    }
}

/// `__wasi_fdstat_t`. libc derives `O_RDONLY`/`O_RDWR` and `isatty` from the rights.
fn fdstat(fd: &Fd) -> Vec<u8> {
    let readable = |yes: bool| if yes { RIGHT_READ } else { 0 };
    let writable = |yes: bool| if yes { RIGHT_WRITE } else { 0 };
    let (kind, flags, rights, inheriting) = match fd {
        Fd::File { append, read, write, .. } => {
            let other = RIGHTS_ALL & !(RIGHT_READ | RIGHT_WRITE);
            let rights = other | readable(*read) | writable(*write);
            (FILETYPE_REGULAR, u16::from(*append), rights, 0)
        }
        Fd::Dir { .. } => {
            let rights = RIGHTS_ALL & !(RIGHT_READ | RIGHT_WRITE | RIGHT_SEEK | RIGHT_TELL);
            (FILETYPE_DIRECTORY, 0, rights, RIGHTS_ALL)
        }
        Fd::Pipe { end, .. } => {
            (FILETYPE_UNKNOWN, 0, readable(*end == End::Read) | writable(*end == End::Write), 0)
        }
    };
    let mut out = vec![0; 24];
    out[0] = kind;
    out[2..4].copy_from_slice(&flags.to_le_bytes());
    out[8..16].copy_from_slice(&rights.to_le_bytes());
    out[16..24].copy_from_slice(&inheriting.to_le_bytes());
    out
}

/// `__wasi_filestat_t`
fn filestat(stat: &Stat) -> Vec<u8> {
    let mut out = Vec::with_capacity(64);
    let kind = filetype(stat.file_type).into();
    for field in [0, stat.ino, kind, stat.nlink.into(), stat.size, stat.atim, stat.mtim, stat.ctim]
    {
        out.extend_from_slice(&u64::to_le_bytes(field));
    }
    out
}
