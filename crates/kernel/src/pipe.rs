//! Byte pipes. Stdio is made of these, and guest-to-guest pipes can reuse them unchanged.

use std::collections::{BTreeMap, VecDeque};

use crate::errno::{Errno, Result};

pub const PIPE_CAPACITY: usize = 64 * 1024;

pub type PipeId = u32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    Read,
    Write,
}

/// `Pending` means "nothing to do yet, ask again after the other end moves".
#[derive(Debug, PartialEq, Eq)]
pub enum Io<T> {
    Ready(T),
    Pending,
}

#[derive(Default)]
struct Pipe {
    buffer: VecDeque<u8>,
    readers: u32,
    writers: u32,
}

#[derive(Default)]
pub struct Pipes {
    pipes: BTreeMap<PipeId, Pipe>,
    next_id: PipeId,
}

impl Pipes {
    /// Creates a pipe with one reader and one writer.
    pub fn create(&mut self) -> PipeId {
        self.next_id += 1;
        self.pipes.insert(self.next_id, Pipe { readers: 1, writers: 1, ..Pipe::default() });
        self.next_id
    }

    /// An empty result means end of file: every writer is gone.
    pub fn read(&mut self, id: PipeId, max: usize) -> Result<Io<Vec<u8>>> {
        let pipe = self.pipes.get_mut(&id).ok_or(Errno::BadF)?;
        if max == 0 {
            return Ok(Io::Ready(Vec::new()));
        }
        if pipe.buffer.is_empty() && pipe.writers > 0 {
            return Ok(Io::Pending);
        }
        let n = max.min(pipe.buffer.len());
        Ok(Io::Ready(pipe.buffer.drain(..n).collect()))
    }

    /// Accepts as much as fits and returns that count.
    pub fn write(&mut self, id: PipeId, data: &[u8]) -> Result<Io<usize>> {
        let pipe = self.pipes.get_mut(&id).ok_or(Errno::BadF)?;
        if pipe.readers == 0 {
            return Err(Errno::Pipe);
        }
        if data.is_empty() {
            return Ok(Io::Ready(0));
        }
        let room = PIPE_CAPACITY - pipe.buffer.len();
        if room == 0 {
            return Ok(Io::Pending);
        }
        let n = room.min(data.len());
        pipe.buffer.extend(&data[..n]);
        Ok(Io::Ready(n))
    }

    pub fn retain(&mut self, id: PipeId, end: End) -> Result<()> {
        let pipe = self.pipes.get_mut(&id).ok_or(Errno::BadF)?;
        match end {
            End::Read => pipe.readers += 1,
            End::Write => pipe.writers += 1,
        }
        Ok(())
    }

    pub fn readiness(&self, id: PipeId, end: End) -> Result<(usize, bool)> {
        let pipe = self.pipes.get(&id).ok_or(Errno::BadF)?;
        Ok(match end {
            End::Read => (pipe.buffer.len(), pipe.writers == 0),
            End::Write => (PIPE_CAPACITY - pipe.buffer.len(), pipe.readers == 0),
        })
    }

    pub fn close(&mut self, id: PipeId, end: End) {
        let Some(pipe) = self.pipes.get_mut(&id) else { return };
        match end {
            End::Read => pipe.readers -= 1,
            End::Write => pipe.writers -= 1,
        }
        if pipe.readers == 0 && pipe.writers == 0 {
            self.pipes.remove(&id);
        }
    }

    pub fn len(&self) -> usize {
        self.pipes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pipes.is_empty()
    }
}
