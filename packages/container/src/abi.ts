/**
 * Wire format between a process Worker and the kernel.
 * Mirrors `crates/kernel/src/abi.rs`; `cargo test` fails if the two differ.
 */
export const ABI_VERSION = 2;
export const HEADER_LEN = 56;
export const MAX_DATA = 65536;
export const MESSAGE_LEN = HEADER_LEN + MAX_DATA;

/** The shared buffer is one state word, padding to 8 bytes, then the message. */
export const MESSAGE_OFFSET = 8;
export const CHANNEL_LEN = MESSAGE_OFFSET + MESSAGE_LEN;

export const IDLE = 0;
export const REQUESTED = 1;
export const REPLIED = 2;

export const Op = {
  FdRead: 1,
  FdWrite: 2,
  FdPread: 3,
  FdPwrite: 4,
  FdSeek: 5,
  FdClose: 6,
  FdFdstatGet: 7,
  FdFdstatSetFlags: 8,
  FdFilestatGet: 9,
  FdFilestatSetSize: 10,
  FdFilestatSetTimes: 11,
  FdPrestat: 12,
  FdReaddir: 13,
  FdRenumber: 14,
  FdSync: 15,
  FdAllocate: 16,
  Pipe: 17,
  Poll: 18,
  PathOpen: 20,
  PathCreateDirectory: 21,
  PathRemoveDirectory: 22,
  PathUnlinkFile: 23,
  PathRename: 24,
  PathFilestatGet: 25,
  PathFilestatSetTimes: 26,
} as const;

/** WASI preview 1 errors that the host side raises or names itself. */
export const Errno = {
  SUCCESS: 0,
  EAGAIN: 6,
  EBADF: 8,
  ENOEXEC: 45,
  ESRCH: 71,
  EEXIST: 20,
  EFAULT: 21,
  EINVAL: 28,
  EISDIR: 31,
  ENOENT: 44,
  ENOMEM: 48,
  ENOSPC: 51,
  ENOTDIR: 54,
  ENOTSUP: 58,
  EPIPE: 64,
  ENOTCAPABLE: 76,
} as const;
