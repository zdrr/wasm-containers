import { Errno, MAX_DATA, Op } from "./abi.ts";
import type { SyscallChannel } from "./channel.ts";
import type { Child, Control, ProcessInit } from "./protocol.ts";
import type { WasiImports } from "./wasi.ts";

const decoder = new TextDecoder("utf-8", { fatal: true });
const pause = new Int32Array(new SharedArrayBuffer(4));

export function processApi(init: ProcessInit, channel: SyscallChannel, memory: () => WebAssembly.Memory) {
  function bytes(ptr: number, size: number) {
    return new Uint8Array(memory().buffer, ptr >>> 0, size >>> 0);
  }
  function view(ptr: number, size: number) {
    return new DataView(memory().buffer, ptr >>> 0, size);
  }
  function string(ptr: number, len: number) {
    if (len >>> 0 > MAX_DATA) throw RangeError();
    return decoder.decode(bytes(ptr, len).slice());
  }
  function request(data: Control) {
    const words = new Int32Array(init.control);
    Atomics.store(words, 0, 0);
    self.postMessage(data);
    while (!Atomics.load(words, 0)) Atomics.wait(words, 0, 0);
    return words[1]!;
  }
  function spawn(child: Child) {
    if (typeof child.executable !== "string" || !child.executable.startsWith("/") || !Array.isArray(child.argv)
      || child.argv.some(a => typeof a !== "string") || !child.env || typeof child.env !== "object"
      || Object.values(child.env).some(v => typeof v !== "string")
      || !Array.isArray(child.fds) || child.fds.length > 3 || new Set(child.fds.map(b => b.child)).size !== child.fds.length
      || child.fds.some(b => !Number.isInteger(b.child) || b.child < 0 || b.child > 2
        || !Number.isInteger(b.parent) || b.parent < 0 || b.parent > 0xffffffff)) return -Errno.EINVAL;
    return request({ type: "spawn", child });
  }
  function pipe(r: number, w: number) {
    const read = view(r, 4), write = view(w, 4);
    const result = channel.call(Op.Pipe, []);
    if (!result.errno) {
      read.setUint32(0, Number(result.value & 0xffffffffn), true);
      write.setUint32(0, Number(result.value >> 32n), true);
    }
    return result.errno;
  }
  function vector(ptr: number, count: number) {
    if (count >>> 0 > 2048) throw RangeError();
    const pointers = view(ptr, count * 4);
    let remaining = MAX_DATA;
    return Array.from({ length: count }, (_, i) => {
      const start = pointers.getUint32(i * 4, true);
      const part = bytes(start, Math.min(remaining, memory().buffer.byteLength - start));
      const end = part.indexOf(0);
      if (end < 0) throw RangeError();
      remaining -= end + 1;
      return decoder.decode(part.slice(0, end));
    });
  }
  const status = new Int32Array(init.control);
  const runtime = {
    getpid: () => init.pid,
    process_id: () => init.pid,
    parent_process_id: () => init.parent,
    pipe: (out: number) => -pipe(out, (out >>> 0) + 4),
    spawn(ptr: number, len: number) {
      const desc = JSON.parse(string(ptr, len));
      if ((desc.cwd && desc.cwd !== "/") || (desc.processKind && desc.processKind !== "process")) return -Errno.ENOTSUP;
      return spawn(desc);
    },
    wait(pid: number, out: number) {
      const result = view(out, 8);
      const value = request({ type: "wait", pid });
      if (value < 0) return value;
      result.setInt32(0, status[2]!, true);
      result.setInt32(4, status[3]!, true);
      return 0;
    },
    kill: (pid: number, signal: number) => request({ type: "kill", pid, signal }),
    fd_kind(fd: number) {
      const result = channel.call(Op.FdFdstatGet, [fd]);
      if (result.errno) return -result.errno;
      return result.data[0] === 4 ? 3 : result.data[0] === 3 ? 4 : 1;
    },
    read(fd: number, ptr: number, size: number) {
      const target = bytes(ptr, Math.min(size >>> 0, MAX_DATA));
      const result = channel.call(Op.FdRead, [fd, target.length, 1]);
      if (result.errno) return -result.errno;
      target.set(result.data);
      return result.data.length;
    },
    write(fd: number, ptr: number, size: number) {
      const data = bytes(ptr, Math.min(size >>> 0, MAX_DATA));
      channel.payload.set(data);
      const result = channel.call(Op.FdWrite, [fd, 0, 1], data.length);
      return result.errno ? -result.errno : Number(result.value);
    },
  };
  const wasix = {
    sock_open: () => Errno.ENOTSUP, sock_connect: () => Errno.ENOTSUP,
    fd_pipe: pipe,
    proc_spawn3(n: number, nl: number, a: number, ac: number, e: number, ec: number, ops: number,
      count: number, _d: number, dc: number, _search: number, _path: number, _len: number, out: number) {
      const result = view(out, 4);
      if (dc || count >>> 0 > 32) return Errno.ENOTSUP;
      let executable = string(n, nl);
      const argv = vector(a, ac);
      const env = e ? Object.fromEntries(vector(e, ec).map(s => {
        const pos = s.indexOf("=");
        return [s.slice(0, pos), s.slice(pos + 1)];
      })) : { ...init.env };
      const map = new Map([[0, 0], [1, 1], [2, 2]]);
      const opened: number[] = [];
      try {
        const actions = view(ops, count * 56);
        for (let i = 0; i < count; i++) {
          const base = i * 56, cmd = actions.getUint8(base), fd = actions.getUint32(base + 4, true);
          const src = actions.getUint32(base + 8, true);
          if (cmd === 0) map.delete(fd);
          else if (cmd === 1) map.set(fd, map.get(src) ?? src);
          else {
            const path = string(actions.getUint32(base + 12, true), actions.getUint32(base + 16, true));
            if (cmd === 2 && path === "/dev/null") map.delete(fd);
            else if (cmd === 2) {
              const data = new TextEncoder().encode(path.replace(/^\/+/, ""));
              channel.payload.set(data);
              const file = channel.call(Op.PathOpen, [3, actions.getUint16(base + 24, true),
                actions.getBigUint64(base + 32, true), actions.getUint16(base + 48, true)], data.length);
              if (file.errno) return file.errno;
              opened.push(Number(file.value));
              map.set(fd, Number(file.value));
            }
            else if (cmd === 3 && path.startsWith("/")) env.PWD = path;
            else return Errno.ENOTSUP;
          }
        }
        if (!executable.includes("/")) executable = "/bin/" + executable;
        const fds = Array.from(map, ([child, parent]) => ({ child, parent }));
        const pid = spawn({ executable, argv, env, fds });
        if (pid < 0) return -pid;
        result.setInt32(0, pid, true);
        return 0;
      } finally {
        for (const fd of opened) channel.call(Op.FdClose, [fd]);
      }
    },
    proc_join(ptr: number, flags: number, out: number) {
      const id = view(ptr, 8), result = view(out, 6);
      const pid = id.getUint8(0) === 1 ? id.getUint32(4, true) : 0;
      bytes(out, 6).fill(0);
      for (;;) {
        const value = request({ type: "wait", pid });
        if (value === -6) {
          if (flags & 1) return 0;
          Atomics.wait(pause, 0, 0, 5);
          continue;
        }
        if (value < 0) return -value;
        id.setUint8(0, 1);
        id.setUint32(4, value, true);
        result.setUint8(0, status[2]! + 1);
        result.setUint16(status[2] ? 4 : 2, status[3]!, true);
        return 0;
      }
    },
  };
  function guard(calls: WasiImports, sign: number): WasiImports {
    const obj = Object.create(null);
    for (const [name, call] of Object.entries(calls)) obj[name] = (...args: number[]) => {
      if (args.length < call.length || !args.every(n => Number.isInteger(n) && (n | 0) === n)) return sign * Errno.EINVAL;
      try { return call(...args as never[]); }
      catch (error) { return sign * (error instanceof RangeError ? Errno.EFAULT : Errno.EINVAL); }
    };
    return obj;
  }
  return {
    wasi: guard({ "thread-spawn": (arg: number) => request({ type: "thread", arg }) }, -1),
    runtime_proc: guard(runtime, -1), wasix_32v1: guard(wasix, 1),
  };
}
