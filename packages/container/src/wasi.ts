import { Errno, MAX_DATA, Op } from "./abi.ts";
import type { SyscallChannel } from "./channel.ts";

/** A guest pointer or length that does not fit inside its memory. */
class Fault extends Error {}

const MAX_IOVECS = 1024;
const CLOCK_REALTIME = 0;
const CLOCK_MONOTONIC = 1;
const EVENTTYPE_CLOCK = 0;
const SUBCLOCK_ABSTIME = 1;
const DIRENT_LEN = 24;

export interface WasiOptions {
  channel: SyscallChannel;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  /** Reports the exit code. The guest never runs again afterwards. */
  exit(code: number): never;
}

export type WasiImports = Record<string, (...args: never[]) => number>;

/**
 * Everything a guest can call. The preview 1 namespace is one part of the boundary. A function absent here does
 * not exist for the guest, so review any addition as a security change.
 *
 * Pointers arrive as signed i32, so each one goes through `>>> 0` or a checked accessor.
 */
export function createWasi(options: WasiOptions, getMemory: () => WebAssembly.Memory): WasiImports {
  const { channel } = options;
  const encoder = new TextEncoder();

  function range(ptr: number, length: number): Uint8Array<ArrayBuffer> {
    const { buffer } = getMemory();
    const start = ptr >>> 0;
    const size = length >>> 0;
    if (start + size > buffer.byteLength) throw new Fault();
    return new Uint8Array(buffer as ArrayBuffer, start, size);
  }

  function view(ptr: number, length: number): DataView {
    const { buffer, byteOffset } = range(ptr, length);
    return new DataView(buffer, byteOffset, length);
  }

  const setU32 = (ptr: number, value: number) => view(ptr, 4).setUint32(0, value, true);
  const setU64 = (ptr: number, value: bigint) => view(ptr, 8).setBigUint64(0, value, true);

  function iovecs(ptr: number, count: number): Uint8Array<ArrayBuffer>[] | null {
    if (count >>> 0 > MAX_IOVECS) return null;
    const list = view(ptr, count * 8);
    return Array.from({ length: count }, (_, i) =>
      range(list.getUint32(i * 8, true), list.getUint32(i * 8 + 4, true)),
    );
  }

  /** Copies a string argument into the request. Returns -1 if it is too long to be a path. */
  function putPath(ptr: number, length: number, at = 0): number {
    const path = range(ptr, length);
    if (at + path.length > 8192) return -1;
    channel.payload.set(path, at);
    return path.length;
  }

  function write(op: number, args: (number | bigint)[], iovs: number, count: number, out: number): number {
    const buffers = iovecs(iovs, count);
    if (!buffers) return Errno.EINVAL;
    range(out, 4);
    let length = 0;
    for (const buffer of buffers) {
      const part = buffer.subarray(0, MAX_DATA - length);
      channel.payload.set(part, length);
      length += part.length;
    }
    const reply = channel.call(op, args, length);
    if (reply.errno === 0) setU32(out, Number(reply.value));
    return reply.errno;
  }

  function read(op: number, args: (max: number) => (number | bigint)[], iovs: number, count: number, out: number): number {
    const buffers = iovecs(iovs, count);
    if (!buffers) return Errno.EINVAL;
    range(out, 4);
    const max = Math.min(MAX_DATA, buffers.reduce((sum, buffer) => sum + buffer.length, 0));
    const reply = channel.call(op, args(max));
    if (reply.errno !== 0) return reply.errno;
    let offset = 0;
    for (const buffer of buffers) {
      const part = reply.data.subarray(offset, offset + buffer.length);
      buffer.set(part);
      offset += part.length;
    }
    setU32(out, offset);
    return 0;
  }

  /** Runs an operation on a path and optionally copies its reply to `out`. */
  function pathCall(op: number, args: (number | bigint)[], path: number, length: number, out?: number): number {
    const size = putPath(path, length);
    if (size < 0) return Errno.EINVAL;
    return store(channel.call(op, args, size), out);
  }

  function store(reply: { errno: number; data: Uint8Array }, out?: number): number {
    if (reply.errno === 0 && out !== undefined) range(out, reply.data.length).set(reply.data);
    return reply.errno;
  }

  function strings(values: readonly string[]) {
    const encoded = values.map((value) => encoder.encode(`${value}\0`));
    const size = encoded.reduce((sum, bytes) => sum + bytes.length, 0);
    return {
      sizes(count: number, bytes: number): number {
        setU32(count, encoded.length);
        setU32(bytes, size);
        return 0;
      },
      get(pointers: number, buffer: number): number {
        const table = view(pointers, encoded.length * 4);
        const target = range(buffer, size);
        let offset = 0;
        encoded.forEach((bytes, i) => {
          table.setUint32(i * 4, (buffer >>> 0) + offset, true);
          target.set(bytes, offset);
          offset += bytes.length;
        });
        return 0;
      },
    };
  }

  function now(clock: number): bigint | null {
    if (clock === CLOCK_REALTIME) return BigInt(Math.round((performance.timeOrigin + performance.now()) * 1000)) * 1000n;
    if (clock === CLOCK_MONOTONIC) return BigInt(Math.round(performance.now() * 1000)) * 1000n;
    return null;
  }

  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const args = strings(options.args);
  const env = strings(Object.entries(options.env).map(([name, value]) => `${name}=${value}`));
  const unsupported = () => Errno.ENOTSUP;

  const calls: Record<string, (...args: any[]) => number> = {
    args_get: args.get,
    args_sizes_get: args.sizes,
    environ_get: env.get,
    environ_sizes_get: env.sizes,

    clock_res_get(clock: number, out: number) {
      if (now(clock) === null) return Errno.EINVAL;
      setU64(out, 1000n);
      return 0;
    },
    clock_time_get(clock: number, _precision: bigint, out: number) {
      const time = now(clock);
      if (time === null) return Errno.EINVAL;
      setU64(out, time);
      return 0;
    },
    random_get(ptr: number, length: number) {
      const buffer = range(ptr, length);
      for (let i = 0; i < buffer.length; i += 65536) {
        const part = buffer.subarray(i, i + 65536);
        part.set(crypto.getRandomValues(new Uint8Array(part.length)));
      }
      return 0;
    },
    sched_yield: () => 0,
    proc_exit: (code: number) => options.exit(code >>> 0),
    proc_raise: unsupported,

    fd_read: (fd: number, iovs: number, count: number, out: number) =>
      read(Op.FdRead, (max) => [fd >>> 0, max], iovs, count, out),
    fd_pread: (fd: number, iovs: number, count: number, offset: bigint, out: number) =>
      read(Op.FdPread, (max) => [fd >>> 0, max, offset], iovs, count, out),
    fd_write: (fd: number, iovs: number, count: number, out: number) =>
      write(Op.FdWrite, [fd >>> 0], iovs, count, out),
    fd_pwrite: (fd: number, iovs: number, count: number, offset: bigint, out: number) =>
      write(Op.FdPwrite, [fd >>> 0, offset], iovs, count, out),
    fd_seek(fd: number, offset: bigint, whence: number, out: number) {
      range(out, 8);
      const reply = channel.call(Op.FdSeek, [fd >>> 0, offset, whence >>> 0]);
      if (reply.errno === 0) setU64(out, reply.value);
      return reply.errno;
    },
    fd_tell: (fd: number, out: number) => calls.fd_seek!(fd, 0n, 1, out),
    fd_close: (fd: number) => channel.call(Op.FdClose, [fd >>> 0]).errno,
    fd_sync: (fd: number) => channel.call(Op.FdSync, [fd >>> 0]).errno,
    fd_datasync: (fd: number) => channel.call(Op.FdSync, [fd >>> 0]).errno,
    fd_advise: (fd: number) => channel.call(Op.FdSync, [fd >>> 0]).errno,
    fd_allocate: (fd: number, offset: bigint, length: bigint) =>
      channel.call(Op.FdAllocate, [fd >>> 0, offset, length]).errno,
    fd_renumber: (from: number, to: number) => channel.call(Op.FdRenumber, [from >>> 0, to >>> 0]).errno,
    fd_fdstat_get: (fd: number, out: number) => store(channel.call(Op.FdFdstatGet, [fd >>> 0]), out),
    fd_fdstat_set_flags: (fd: number, flags: number) =>
      channel.call(Op.FdFdstatSetFlags, [fd >>> 0, flags >>> 0]).errno,
    fd_fdstat_set_rights: unsupported,
    fd_filestat_get: (fd: number, out: number) => store(channel.call(Op.FdFilestatGet, [fd >>> 0]), out),
    fd_filestat_set_size: (fd: number, size: bigint) => channel.call(Op.FdFilestatSetSize, [fd >>> 0, size]).errno,
    fd_filestat_set_times: (fd: number, atim: bigint, mtim: bigint, flags: number) =>
      channel.call(Op.FdFilestatSetTimes, [fd >>> 0, atim, mtim, flags >>> 0]).errno,
    fd_prestat_get(fd: number, out: number) {
      const reply = channel.call(Op.FdPrestat, [fd >>> 0]);
      if (reply.errno !== 0) return reply.errno;
      const prestat = view(out, 8);
      prestat.setUint32(0, 0, true); // tag: directory
      prestat.setUint32(4, reply.data.length, true);
      return 0;
    },
    fd_prestat_dir_name(fd: number, out: number, length: number) {
      const reply = channel.call(Op.FdPrestat, [fd >>> 0]);
      if (reply.errno === 0 && reply.data.length > length >>> 0) return Errno.EINVAL;
      return store(reply, out);
    },
    fd_readdir(fd: number, out: number, length: number, cookie: bigint, used: number) {
      const target = range(out, length);
      range(used, 4);
      // A short result means "end of directory" to the guest, so when its buffer is bigger than
      // one reply we have to keep asking, resuming after the last complete entry.
      let filled = 0;
      for (;;) {
        const max = Math.min(MAX_DATA, target.length - filled);
        const reply = channel.call(Op.FdReaddir, [fd >>> 0, max, cookie]);
        if (reply.errno !== 0) return reply.errno;
        target.set(reply.data, filled);
        if (reply.data.length < max || filled + max === target.length) {
          setU32(used, filled + reply.data.length);
          return 0;
        }
        const entries = new DataView(reply.data.buffer, reply.data.byteOffset, reply.data.length);
        let end = 0;
        while (end + DIRENT_LEN <= max) {
          const next = end + DIRENT_LEN + entries.getUint32(end + 16, true);
          if (next > max) break;
          cookie = entries.getBigUint64(end, true);
          end = next;
        }
        filled += end;
      }
    },

    path_open(
      dir: number, _lookup: number, path: number, length: number, oflags: number,
      rights: bigint, _inheriting: bigint, fdflags: number, out: number,
    ) {
      range(out, 4);
      const size = putPath(path, length);
      if (size < 0) return Errno.EINVAL;
      const reply = channel.call(Op.PathOpen, [dir >>> 0, oflags >>> 0, rights, fdflags >>> 0], size);
      if (reply.errno === 0) setU32(out, Number(reply.value));
      return reply.errno;
    },
    path_create_directory: (dir: number, path: number, length: number) =>
      pathCall(Op.PathCreateDirectory, [dir >>> 0], path, length),
    path_remove_directory: (dir: number, path: number, length: number) =>
      pathCall(Op.PathRemoveDirectory, [dir >>> 0], path, length),
    path_unlink_file: (dir: number, path: number, length: number) =>
      pathCall(Op.PathUnlinkFile, [dir >>> 0], path, length),
    path_filestat_get: (dir: number, _lookup: number, path: number, length: number, out: number) =>
      pathCall(Op.PathFilestatGet, [dir >>> 0], path, length, out),
    path_filestat_set_times: (
      dir: number, _lookup: number, path: number, length: number, atim: bigint, mtim: bigint, flags: number,
    ) => pathCall(Op.PathFilestatSetTimes, [dir >>> 0, atim, mtim, flags >>> 0], path, length),
    path_rename(from: number, old: number, oldLength: number, to: number, path: number, length: number) {
      const first = putPath(old, oldLength);
      if (first < 0) return Errno.EINVAL;
      const second = putPath(path, length, first);
      if (second < 0) return Errno.EINVAL;
      return channel.call(Op.PathRename, [from >>> 0, to >>> 0, first], first + second).errno;
    },
    path_link: unsupported,
    path_symlink: unsupported,
    path_readlink(dir: number, ptr: number, len: number) {
      // Existing entries cannot be symbolic links in this VFS.
      return pathCall(Op.PathFilestatGet, [dir >>> 0], ptr, len) || Errno.EINVAL;
    },

    poll_oneoff(subscriptions: number, events: number, count: number, out: number) {
      count >>>= 0;
      if (count === 0 || count > MAX_IOVECS) return Errno.EINVAL;
      const input = view(subscriptions, count * 48);
      const output = view(events, count * 32);
      range(out, 4);
      const fds = [];
      const timers = [];
      for (let i = 0; i < count; i++) {
        const at = i * 48;
        const type = input.getUint8(at + 8);
        if (type !== EVENTTYPE_CLOCK) {
          if (type > 2) return Errno.EINVAL;
          fds.push({ type, userdata: input.getBigUint64(at, true), fd: input.getUint32(at + 16, true) });
          continue;
        }
        const time = now(input.getUint32(at + 16, true));
        if (time === null) return Errno.EINVAL;
        const timeout = input.getBigUint64(at + 24, true);
        const absolute = input.getUint16(at + 40, true) & SUBCLOCK_ABSTIME;
        const delay = Number(absolute ? timeout - time : timeout) / 1e6;
        timers.push({ userdata: input.getBigUint64(at, true), due: performance.now() + Math.max(0, delay) });
      }
      const first = Math.min(...timers.map((timer) => timer.due));
      for (;;) {
        let n = 0;
        function emit(userdata: bigint, type: number, errno: number, value: bigint) {
          const at = n++ * 32;
          output.setBigUint64(at, userdata, true);
          output.setBigUint64(at + 8, BigInt(errno | (type << 16)), true);
          output.setBigUint64(at + 16, value & 0xffffffffn, true);
          output.setBigUint64(at + 24, value >> 32n, true);
        }
        for (const { type, userdata, fd } of fds) {
          const result = channel.call(Op.Poll, [fd, type]);
          if (result.errno || result.value) emit(userdata, type, result.errno, result.value);
        }
        const now = performance.now();
        for (const timer of timers) if (timer.due <= now) emit(timer.userdata, 0, 0, 0n);
        if (n) {
          setU32(out, n);
          return 0;
        }
        Atomics.wait(sleeper, 0, 0, Math.min(first - now, fds.length ? 5 : Infinity));
      }
    },

    sock_accept: unsupported,
    sock_recv: unsupported,
    sock_send: unsupported,
    sock_shutdown: unsupported,
  };

  const guarded = Object.entries(calls).map(([name, call]) => [
    name,
    (...values: unknown[]) => {
      try {
        return call(...values);
      } catch (error) {
        if (error instanceof Fault) return Errno.EFAULT;
        throw error;
      }
    },
  ]);
  // No prototype: imports are looked up with a normal property read, so an ordinary object would
  // also offer guests `constructor` and the rest of `Object.prototype`.
  return Object.assign(Object.create(null), Object.fromEntries(guarded)) as WasiImports;
}
