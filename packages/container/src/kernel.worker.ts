/**
 * Owns one container: the Rust kernel plus a Worker per process. Nothing in here may block,
 * because every process in the container is served from this event loop.
 */
import { type Snapshot, openSnapshot, save, restore } from "./storage.ts";
import { compile } from "./modules.ts";
import { Errno, CHANNEL_LEN, MAX_DATA, MESSAGE_OFFSET, REPLIED } from "./abi.ts";
import { Kernel, KernelError } from "./kernel.ts";
import type { ApiRequest, Child, SpawnRequest, FileContents, FromKernel, FromProcess, KernelApi, Method, ProcessInit } from "./protocol.ts";

const DEFAULT_FS_BYTES = 256 * 1024 * 1024;
const EXIT_KILLED = 137;
const EXIT_NOT_STARTED = 126;

type Lane = { worker: Worker; message: Uint8Array; state: Int32Array };
interface Process {
  init: Omit<ProcessInit, "channel" | "control">;
  threads: Set<Lane>;
  children: Map<number, { kind: number; code: number } | null>;
  started: PromiseWithResolvers<number>;
  exited: PromiseWithResolvers<number>;
}

let pages = 4096;
let sharedPages = 0;
let nextThread = 1;
const pending = new Map<Lane, number>();

async function launch(request: SpawnRequest, owner?: Process, fds: Child["fds"] = []) {
  const { path, args, stdin, env } = request;
  if (crashed) throw new KernelError("EIO", "kernel unavailable");
  const bytes = kernel.readFile(path);
  let program;
  try {
    program = await compile(bytes, pages);
  } catch (error) {
    throw new KernelError("ENOEXEC", path + ": " + error);
  }
  const parent = owner?.init.pid ?? 0;
  if (owner && (processes.get(parent) !== owner || owner.children.size >= 256))
    throw new KernelError("EAGAIN", "child limit or parent gone");
  if (crashed) throw new KernelError("EIO", "kernel unavailable");
  if (processes.size >= 64) throw new KernelError("EAGAIN", "process limit");
  const memory = program.shared && new WebAssembly.Memory({
    ...program.shared,
    initial: Math.max(program.shared.initial, Math.min(sharedPages, program.shared.maximum!)),
  });
  // The host chooses the pid, including for all guest-initiated children.
  const pid = kernel.spawn([path, ...args].join(" ").replaceAll("\n", "\\n"));
  const p: Process = {
    init: { module: program.module, memory, pid, parent, args: [path, ...args], env },
    threads: new Set(), children: new Map(),
    started: Promise.withResolvers(), exited: Promise.withResolvers(),
  };
  // A descriptor binding can fail before the first Worker is started.
  p.started.promise.catch(() => {});
  processes.set(pid, p);
  owner?.children.set(pid, null);
  try {
    if (!stdin) kernel.hostClose(pid, 0);
    for (const binding of fds) kernel.bindStdio(parent, binding.parent, pid, binding.child);
    // Unbound child output has no page reader. Drain it as a sink.
    if (owner) for (const fd of [1, 2] as const) {
      if (!fds.some(binding => binding.child === fd)) void drain(pid, fd);
    }
    startWorker(p);
    return await p.started.promise;
  } catch (error) {
    finish(pid, EXIT_NOT_STARTED);
    owner?.children.delete(pid);
    throw error;
  }
}

async function drain(pid: number, fd: 1 | 2) {
  while (processes.has(pid) && (await api.readOutput(pid, fd)).length) {
    // Drop the chunk and wait for the next one.
  }
}

function startWorker(p: Process, thread?: ProcessInit["thread"]) {
  const { pid, parent } = p.init;
  const channel = new SharedArrayBuffer(CHANNEL_LEN);
  const control = new SharedArrayBuffer(16);
  const worker = new Worker(new URL("./process.worker.ts", import.meta.url), { type: "module" });
  const lane = { worker, state: new Int32Array(channel, 0, 1), message: new Uint8Array(channel, MESSAGE_OFFSET) };
  p.threads.add(lane);
  const answer = (value: number, kind = 0, code = 0) => {
    const words = new Int32Array(control);
    words.set([value, kind, code], 1);
    Atomics.store(words, 0, 1);
    Atomics.notify(words, 0);
  };
  const refuse = (message: string) => {
    p.started.reject(new KernelError("ENOEXEC", message));
    finish(pid, EXIT_NOT_STARTED);
  };
  worker.onmessage = guard(({ data }: MessageEvent<FromProcess>) => {
    if (!processes.has(pid) || !p.threads.has(lane)) return;
    switch (data.type) {
      case "syscall":
        if (kernel.syscall(pid, lane.message)) reply(lane);
        else pending.set(lane, pid);
        return settle();
      case "ready":
        if (!parent) exits.set(pid, p.exited.promise);
        return p.started.resolve(pid);
      case "refused": return refuse(data.message);
      case "exit": return finish(pid, data.code);
      case "returned":
        p.threads.delete(lane);
        return worker.terminate();
      case "thread":
        if (!p.init.memory || p.threads.size >= 16) return answer(-6);
        try {
          const id = nextThread++;
          startWorker(p, { id, arg: data.arg });
          return answer(id);
        } catch { return answer(-6); }
      case "spawn": {
        const { executable, argv, env, fds } = data.child;
        void launch({ path: executable, args: argv.slice(1), env, stdin: false }, p, fds)
          .then(answer, error => {
            if (error instanceof WebAssembly.RuntimeError) return crash(error);
            answer(-(Errno[error.code as keyof typeof Errno] ?? Errno.EINVAL));
          });
        return;
      }
      case "wait": {
        const child = data.pid || [...p.children].find(([, status]) => status)?.[0] || p.children.keys().next().value;
        if (!child || !p.children.has(child)) return answer(-71);
        const status = p.children.get(child);
        if (!status) return answer(-6);
        p.children.delete(child);
        return answer(child, status.kind, status.code);
      }
      case "kill":
        if (p.children.get(data.pid) !== null) return answer(-71);
        if (![0, 9, 15].includes(data.signal)) return answer(-28);
        if (data.signal) finish(data.pid, 128 + data.signal, data.signal);
        return answer(0);
    }
  });
  worker.onerror = guard((event: ErrorEvent) => {
    event.preventDefault();
    if (p.threads.has(lane)) refuse(event.message || "Worker failed");
  });
  worker.postMessage({ ...p.init, channel, control, thread } satisfies ProcessInit);
}


interface PendingWrite extends PromiseWithResolvers<void> {
  pid: number;
  data: Uint8Array;
}

interface PendingRead extends PromiseWithResolvers<Uint8Array> {
  pid: number;
  fd: 1 | 2;
}

let kernel: Kernel;
let snapshot: Snapshot | undefined;
let saving = Promise.resolve();
let crashed = false;
const processes = new Map<number, Process>();
const exits = new Map<number, Promise<number>>();
const reads = new Set<PendingRead>();
const writes = new Set<PendingWrite>();

const post = (message: FromKernel) => self.postMessage(message);

const api: { [M in Method]: (...params: Parameters<KernelApi[M]>) => ReturnType<KernelApi[M]> | Promise<ReturnType<KernelApi[M]>> } = {
  async boot({ storage, sharedInitialBytes = 0, files = {}, fsBytes = DEFAULT_FS_BYTES, memoryBytes = 256 * 1024 * 1024 }) {
    if (!Number.isSafeInteger(fsBytes) || fsBytes < 0 || !Number.isSafeInteger(sharedInitialBytes) || sharedInitialBytes < 0)
      throw new KernelError("EINVAL", "invalid filesystem or shared memory size");
    sharedPages = Math.ceil(sharedInitialBytes / 65536);
    pages = Math.floor(memoryBytes / 65536);
    if (!Number.isInteger(pages) || pages < 1 || pages > 65536) throw new KernelError("EINVAL", "memoryBytes");
    kernel = await Kernel.load(new URL("../wasm/kernel.wasm", import.meta.url), fsBytes);
    if (storage !== undefined) {
      snapshot = await openSnapshot(storage);
      await restore(kernel, snapshot, fsBytes);
    }
    for (const [path, contents] of Object.entries(files)) kernel.writeFile(path, bytesOf(contents));
  },
  sync() {
    const handle = snapshot;
    if (!handle) throw new KernelError("EINVAL", "boot with storage to use sync()");
    const bytes = kernel.snapshot();
    saving = saving.catch(() => {}).then(() => save(handle, bytes));
    return saving;
  },
  writeFile: (path, contents) => kernel.writeFile(path, bytesOf(contents)),
  readFile: (path) => kernel.readFile(path),
  mkdir: (path) => kernel.mkdir(path),
  processes: () => kernel.processes(),

  spawn: request => launch(request),

  async wait(pid) {
    const exit = exits.get(pid);
    if (!exit) throw new KernelError("ESRCH", `no process ${pid}`);
    const code = await exit;
    exits.delete(pid);
    return code;
  },
  kill: (pid) => finish(pid, EXIT_KILLED),

  readOutput(pid, fd) {
    const read: PendingRead = { pid, fd, ...Promise.withResolvers<Uint8Array>() };
    reads.add(read);
    settle();
    return read.promise;
  },
  closeOutput(pid, fd) {
    kernel.hostClose(pid, fd);
    settle();
  },
  writeInput(pid, data) {
    const write: PendingWrite = { pid, data, ...Promise.withResolvers<void>() };
    writes.add(write);
    settle();
    return write.promise;
  },
  closeInput(pid) {
    kernel.hostClose(pid, 0);
    settle();
  },
};

// A rejected spawn returns no Process to drain the pipes or wait for an exit.
function discardOutput(pid: number) {
  kernel.hostClose(pid, 1);
  kernel.hostClose(pid, 2);
}

/** Ends a process for any reason. Safe to call twice. */
function finish(pid: number, code: number, signal = 0) {
  const process = processes.get(pid);
  if (!process) return;
  processes.delete(pid);
  process.started.reject(new KernelError("ENOEXEC", "process stopped during startup"));
  for (const lane of process.threads) {
    pending.delete(lane);
    lane.worker.terminate();
  }
  for (const [child, status] of process.children) if (!status) finish(child, EXIT_KILLED, 9);
  const parent = processes.get(process.init.parent);
  parent?.children.set(pid, { kind: signal ? 1 : 0, code: signal || code });
  if (!exits.has(pid)) discardOutput(pid);
  kernel.exit(pid);
  process.exited.resolve(code);
  settle();
}

function reply(process: Lane) {
  Atomics.store(process.state, 0, REPLIED);
  Atomics.notify(process.state, 0);
}

/** Moves data until nothing changes. Any I/O can unblock a guest and the other way round. */
function settle() {
  for (let progress = true; progress; ) {
    progress = false;
    for (const [lane, pid] of pending) {
      if (!kernel.syscall(pid, lane.message)) continue;
      pending.delete(lane);
      reply(lane);
      progress = true;
    }
    for (const read of reads) {
      const data = kernel.hostRead(read.pid, read.fd, MAX_DATA);
      if (!data) continue;
      reads.delete(read);
      read.resolve(data);
      progress = true;
    }
    for (const write of writes) {
      try {
        const accepted = kernel.hostWrite(write.pid, write.data);
        write.data = write.data.subarray(accepted);
        progress ||= accepted > 0;
      } catch (error) {
        if (!(error instanceof KernelError)) throw error;
        writes.delete(write);
        write.reject(error);
        continue;
      }
      if (write.data.length === 0) {
        writes.delete(write);
        write.resolve();
      }
    }
  }
}

/** A trap in the kernel is a bug in the kernel. Its state can't be trusted, so stop everything. */
function guard<A extends unknown[]>(handler: (...args: A) => void) {
  return (...args: A) => {
    if (crashed) return;
    try {
      handler(...args);
    } catch (error) {
      crash(error);
    }
  };
}

function crash(error: unknown) {
  if (crashed) return;
  crashed = true;
  for (const p of processes.values()) for (const lane of p.threads) lane.worker.terminate();
  post({ type: "crash", message: kernel?.panicMessage || String(error) });
}

self.onmessage = async ({ data }: MessageEvent<ApiRequest>) => {
  if (crashed) return;
  const { id, method, params } = data;
  try {
    const call = api[method] as (...params: unknown[]) => unknown;
    post({ type: "result", id, value: await call(...params) });
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) return crash(error);
    const code = error instanceof KernelError ? error.code : "EIO";
    post({ type: "error", id, error: { code, message: error instanceof Error ? error.message : String(error) } });
  }
};

function bytesOf(contents: FileContents): Uint8Array {
  return typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
}
