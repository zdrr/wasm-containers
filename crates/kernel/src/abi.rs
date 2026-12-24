//! Wire format shared with the process Worker. Mirrored in `packages/container/src/abi.ts`;
//! `tests/abi_sync.rs` fails if the two drift apart.
//!
//! ```text
//! request:  op u32 | data_len u32 | args 6 x u64 | data
//! reply: errno u32 | data_len u32 | vals 2 x u64 | (unused) | data
//! ```
//! Everything is little-endian and `data` starts at `HEADER_LEN` in both directions.
//!
//! ## Operations
//!
//! | Operation | Arguments | Data | Returns |
//! | --- | --- | --- | --- |
//! | `FdRead` | fd, max, nonblocking | | data |
//! | `FdWrite` | fd, unused, nonblocking | bytes | count |
//! | `Pipe` | | | read fd (low 32 bits), write fd (high 32 bits) |
//! | `Poll` | fd, 1 for read or 2 for write | | available bytes (low 32 bits), hangup (bit 32) |
//! | `FdPread` | fd, max, offset | | data |
//! | `FdPwrite` | fd, offset | bytes | count |
//! | `FdSeek` | fd, delta, whence | | offset |
//! | `FdClose`, `FdSync` | fd | | |
//! | `FdFdstatGet`, `FdFilestatGet` | fd | | the WASI struct |
//! | `FdFdstatSetFlags` | fd, flags | | |
//! | `FdFilestatSetSize` | fd, size | | |
//! | `FdFilestatSetTimes` | fd, atime, mtime, flags | | |
//! | `FdPrestat` | fd | | directory name |
//! | `FdReaddir` | fd, max, cookie | | WASI entries |
//! | `FdRenumber` | from, to | | |
//! | `FdAllocate` | fd, offset, length | | |
//! | `PathOpen` | directory fd, oflags, rights, fdflags | path | fd |
//! | `PathCreateDirectory`, `PathRemoveDirectory`, `PathUnlinkFile` | directory fd | path | |
//! | `PathRename` | from fd, to fd, length of old path | old + new path | |
//! | `PathFilestatGet` | directory fd | path | the WASI struct |
//! | `PathFilestatSetTimes` | directory fd, atime, mtime, flags | path | |

use crate::errno::Errno;

/// Bump on any incompatible change. Checked when a container boots.
pub const ABI_VERSION: u32 = 2;
pub const HEADER_LEN: usize = 56;
pub const MAX_DATA: usize = 64 * 1024;
pub const MESSAGE_LEN: usize = HEADER_LEN + MAX_DATA;

macro_rules! ops {
    ($($name:ident = $value:literal,)*) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        #[repr(u32)]
        pub enum Op { $($name = $value,)* }

        impl Op {
            pub const ALL: &'static [(&'static str, u32)] = &[$((stringify!($name), $value),)*];

            pub fn from_u32(value: u32) -> Option<Self> {
                match value { $($value => Some(Self::$name),)* _ => None }
            }
        }
    };
}

ops! {
    FdRead = 1,
    FdWrite = 2,
    FdPread = 3,
    FdPwrite = 4,
    FdSeek = 5,
    FdClose = 6,
    FdFdstatGet = 7,
    FdFdstatSetFlags = 8,
    FdFilestatGet = 9,
    FdFilestatSetSize = 10,
    FdFilestatSetTimes = 11,
    FdPrestat = 12,
    FdReaddir = 13,
    FdRenumber = 14,
    FdSync = 15,
    FdAllocate = 16,
    Pipe = 17,
    Poll = 18,
    PathOpen = 20,
    PathCreateDirectory = 21,
    PathRemoveDirectory = 22,
    PathUnlinkFile = 23,
    PathRename = 24,
    PathFilestatGet = 25,
    PathFilestatSetTimes = 26,
}

pub struct Request<'a> {
    pub op: u32,
    pub args: [u64; 6],
    pub data: &'a [u8],
}

impl<'a> Request<'a> {
    pub fn decode(message: &'a [u8]) -> Option<Self> {
        let header = message.get(..HEADER_LEN)?;
        let op = u32::from_le_bytes(header[0..4].try_into().ok()?);
        let len = u32::from_le_bytes(header[4..8].try_into().ok()?) as usize;
        let mut args = [0; 6];
        for (arg, bytes) in args.iter_mut().zip(header[8..].chunks_exact(8)) {
            *arg = u64::from_le_bytes(bytes.try_into().ok()?);
        }
        let data = message.get(HEADER_LEN..HEADER_LEN.checked_add(len)?)?;
        Some(Self { op, args, data })
    }

    pub fn encode(op: Op, args: &[u64], data: &[u8]) -> Vec<u8> {
        let mut out = vec![0; HEADER_LEN];
        out[0..4].copy_from_slice(&(op as u32).to_le_bytes());
        out[4..8].copy_from_slice(&(data.len() as u32).to_le_bytes());
        for (i, arg) in args.iter().enumerate() {
            out[8 + i * 8..16 + i * 8].copy_from_slice(&arg.to_le_bytes());
        }
        out.extend_from_slice(data);
        out
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Reply {
    pub errno: u32,
    pub vals: [u64; 2],
    pub data: Vec<u8>,
}

impl Reply {
    pub fn val(value: u64) -> Self {
        Self { vals: [value, 0], ..Self::default() }
    }

    pub fn data(data: Vec<u8>) -> Self {
        Self { data, ..Self::default() }
    }

    pub fn err(errno: Errno) -> Self {
        Self { errno: errno as u32, ..Self::default() }
    }

    /// Writes the reply into `out` and returns the number of bytes used.
    pub fn encode_into(&self, out: &mut [u8]) -> usize {
        let len = HEADER_LEN + self.data.len();
        out[0..4].copy_from_slice(&self.errno.to_le_bytes());
        out[4..8].copy_from_slice(&(self.data.len() as u32).to_le_bytes());
        out[8..16].copy_from_slice(&self.vals[0].to_le_bytes());
        out[16..24].copy_from_slice(&self.vals[1].to_le_bytes());
        out[24..HEADER_LEN].fill(0);
        out[HEADER_LEN..len].copy_from_slice(&self.data);
        len
    }
}
