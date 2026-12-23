//! One `Kernel` is one container: a filesystem, its processes and the pipes between them.
//!
//! The kernel never blocks and never calls out. A syscall that can't finish returns
//! [`Outcome::Blocked`]; the host keeps that guest asleep and collects the reply later from
//! [`Kernel::next_completion`].

pub mod abi;
pub mod errno;
pub mod pipe;
pub mod process;
mod syscalls;
pub mod vfs;

use std::collections::BTreeMap;

use abi::Reply;
use errno::{Errno, Result};
use pipe::{End, Io, PipeId, Pipes};
use process::{Fd, Pid, Process, RawFd};
use vfs::{ROOT, Vfs};

pub const MAX_PROCESSES: usize = 64;

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Done(Reply),
    Blocked,
}

pub struct Kernel {
    pub vfs: Vfs,
    pipes: Pipes,
    processes: BTreeMap<Pid, Process>,
    /// The host's side of each process's stdio. Outlives the process so output can be drained.
    host_ends: BTreeMap<(Pid, RawFd), PipeId>,
    next_pid: Pid,
}

impl Kernel {
    pub fn new(fs_quota: u64) -> Self {
        Self {
            vfs: Vfs::new(fs_quota),
            pipes: Pipes::default(),
            processes: BTreeMap::new(),
            host_ends: BTreeMap::new(),
            next_pid: 1,
        }
    }

    // --- processes --------------------------------------------------------------------------

    /// Registers a process with piped stdio and `/` preopened as fd 3.
    pub fn spawn(&mut self, name: &str) -> Result<Pid> {
        if self.processes.len() >= MAX_PROCESSES {
            return Err(Errno::Again);
        }
        let pid = self.next_pid;
        self.next_pid += 1;
        let mut fds = BTreeMap::new();
        for (fd, end) in [(0, End::Read), (1, End::Write), (2, End::Write)] {
            let id = self.pipes.create();
            self.host_ends.insert((pid, fd), id);
            fds.insert(fd, Fd::Pipe { id, end });
        }
        self.vfs.retain(ROOT)?;
        fds.insert(3, Fd::Dir { ino: ROOT, preopen: Some("/") });
        self.processes.insert(pid, Process { name: name.to_owned(), fds, blocked: None });
        Ok(pid)
    }

    /// Removes a process however it ended and closes everything it had open.
    pub fn exit(&mut self, pid: Pid) {
        let Some(process) = self.processes.remove(&pid) else { return };
        for fd in process.fds.into_values() {
            self.drop_fd(fd);
        }
        self.host_close(pid, 0);
    }

    pub fn processes(&self) -> impl Iterator<Item = (Pid, &str)> {
        self.processes.iter().map(|(pid, process)| (*pid, process.name.as_str()))
    }

    fn drop_fd(&mut self, fd: Fd) {
        match fd {
            Fd::File { ino, .. } | Fd::Dir { ino, .. } => self.vfs.release(ino),
            Fd::Pipe { id, end } => self.pipes.close(id, end),
        }
    }

    // --- syscalls ---------------------------------------------------------------------------

    /// Runs one request from `pid`. A malformed request is reported to the guest as `EINVAL`.
    pub fn syscall(&mut self, pid: Pid, message: &[u8]) -> Outcome {
        let outcome = self.dispatch(pid, message);
        if outcome == Outcome::Blocked
            && let Some(process) = self.processes.get_mut(&pid)
        {
            process.blocked = Some(message.to_vec());
        }
        outcome
    }

    /// Retries blocked requests and returns one that finished. Call until it returns `None`
    /// after every syscall, exit or host I/O, because each of those can unblock others.
    pub fn next_completion(&mut self) -> Option<(Pid, Reply)> {
        let waiting: Vec<Pid> = self
            .processes
            .iter()
            .filter(|(_, process)| process.blocked.is_some())
            .map(|(pid, _)| *pid)
            .collect();
        for pid in waiting {
            let message = self.processes.get_mut(&pid)?.blocked.take()?;
            match self.dispatch(pid, &message) {
                Outcome::Done(reply) => return Some((pid, reply)),
                Outcome::Blocked => self.processes.get_mut(&pid)?.blocked = Some(message),
            }
        }
        None
    }

    // --- host side of stdio -----------------------------------------------------------------

    /// Reads a process's stdout (1) or stderr (2). An empty result is end of file.
    pub fn host_read(&mut self, pid: Pid, fd: RawFd, max: usize) -> Result<Io<Vec<u8>>> {
        if fd == 0 {
            return Err(Errno::BadF);
        }
        let Some(&id) = self.host_ends.get(&(pid, fd)) else {
            return Ok(Io::Ready(Vec::new()));
        };
        let result = self.pipes.read(id, max)?;
        if matches!(&result, Io::Ready(data) if data.is_empty()) {
            self.host_close(pid, fd);
        }
        Ok(result)
    }

    /// Writes to a process's stdin and returns how much was accepted.
    pub fn host_write(&mut self, pid: Pid, data: &[u8]) -> Result<Io<usize>> {
        let id = *self.host_ends.get(&(pid, 0)).ok_or(Errno::Pipe)?;
        self.pipes.write(id, data)
    }

    pub fn host_close(&mut self, pid: Pid, fd: RawFd) {
        if let Some(id) = self.host_ends.remove(&(pid, fd)) {
            self.pipes.close(id, if fd == 0 { End::Write } else { End::Read });
        }
    }

    /// Pipes still alive. Zero once every process has exited and its output was read.
    pub fn open_pipes(&self) -> usize {
        self.pipes.len()
    }
}
