use std::collections::BTreeMap;

use crate::errno::{Errno, Result};
use crate::pipe::{End, PipeId};
use crate::vfs::Ino;

pub type Pid = u32;
pub type RawFd = u32;

pub const MAX_FDS: usize = 1024;

#[derive(Clone)]
pub enum Fd {
    File {
        ino: Ino,
        offset: u64,
        append: bool,
        read: bool,
        write: bool,
    },
    /// `preopen` is the name the guest sees for directories handed to it at startup.
    Dir {
        ino: Ino,
        preopen: Option<&'static str>,
    },
    Pipe {
        id: PipeId,
        end: End,
    },
}

pub struct Process {
    pub name: String,
    pub fds: BTreeMap<RawFd, Fd>,
    /// A request that could not finish yet. It is retried whenever something else changes.
    pub blocked: Option<Vec<u8>>,
}

impl Process {
    pub fn fd(&self, fd: u64) -> Result<&Fd> {
        self.fds.get(&narrow(fd)?).ok_or(Errno::BadF)
    }

    pub fn fd_mut(&mut self, fd: u64) -> Result<&mut Fd> {
        self.fds.get_mut(&narrow(fd)?).ok_or(Errno::BadF)
    }

    pub fn dir(&self, fd: u64) -> Result<Ino> {
        match self.fd(fd)? {
            Fd::Dir { ino, .. } => Ok(*ino),
            _ => Err(Errno::NotDir),
        }
    }

    pub fn has_free_fd(&self) -> bool {
        self.fds.len() < MAX_FDS
    }

    pub fn insert_fd(&mut self, fd: Fd) -> RawFd {
        let free = (0..).find(|n| !self.fds.contains_key(n)).expect("fewer than 2^32 fds are open");
        self.fds.insert(free, fd);
        free
    }
}

pub fn narrow(fd: u64) -> Result<RawFd> {
    RawFd::try_from(fd).map_err(|_| Errno::BadF)
}
