/**
 * Owns one container: the Rust kernel plus a Worker per process. Nothing in here may block,
 * because every process in the container is served from this event loop.
 */
import { CHANNEL_LEN, MAX_DATA, MESSAGE_OFFSET, REPLIED } from "./abi.ts";
import { Kernel, KernelError } from "./kernel.ts";
import type { ApiRequest, FileContents, FromKernel, FromProcess, KernelApi, Method, ProcessInit } from "./protocol.ts";

const DEFAULT_FS_BYTES = 256 * 1024 * 1024;
const EXIT_KILLED = 137;
const EXIT_NOT_STARTED = 126;

interface Process {
  worker: Worker;
  state: Int32Array;
  message: Uint8Array;
  exited: PromiseWithResolvers<number>;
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
let crashed = false;
const processes = new Map<number, Process>();
const exits = new Map<number, Promise<number>>();
const reads = new Set<PendingRead>();
const writes = new Set<PendingWrite>();

const post = (message: FromKernel) => self.postMessage(message);

const api: { [M in Method]: (...params: Parameters<KernelApi[M]>) => ReturnType<KernelApi[M]> | Promise<ReturnType<KernelApi[M]>> } = {
  async boot({ files = {}, fsBytes = DEFAULT_FS_BYTES }) {
    kernel = await Kernel.load(new URL("../wasm/kernel.wasm", import.meta.url), fsBytes);
    for (const [path, contents] of Object.entries(files)) kernel.writeFile(path, bytesOf(contents));
  },
  writeFile: (path, contents) => kernel.writeFile(path, bytesOf(contents)),
  readFile: (path) => kernel.readFile(path),
  mkdir: (path) => kernel.mkdir(path),
  processes: () => kernel.processes(),

  spawn({ path, args, env, stdin }) {
    const program = kernel.readFile(path);
    const channel = new SharedArrayBuffer(CHANNEL_LEN);
    const pid = kernel.spawn([path, ...args].join(" "));
    if (!stdin) kernel.hostClose(pid, 0);

    let worker: Worker | undefined;
    try {
      worker = new Worker(new URL("./process.worker.ts", import.meta.url), { type: "module" });
      worker.postMessage({ channel, program, args: [path, ...args], env } satisfies ProcessInit, [program.buffer]);
    } catch (error) {
      worker?.terminate();
      kernel.exit(pid);
      discardOutput(pid);
      throw error;
    }
    const process: Process = {
      worker,
      state: new Int32Array(channel, 0, 1),
      message: new Uint8Array(channel, MESSAGE_OFFSET),
      exited: Promise.withResolvers(),
    };
    processes.set(pid, process);

    const started = Promise.withResolvers<number>();
    const refuse = (message: string) => {
      if (!processes.has(pid)) return;
      if (!exits.has(pid)) discardOutput(pid);
      started.reject(new KernelError("ENOEXEC", `${path}: ${message}`));
      finish(pid, EXIT_NOT_STARTED);
    };
    // The pid comes from which Worker this is, never from the message, so a process can't pose
    // as another one.
    worker.onmessage = guard(({ data }: MessageEvent<FromProcess>) => {
      if (!processes.has(pid)) return; // sent before it was killed
      switch (data.type) {
        case "syscall":
          if (kernel.syscall(pid, process.message)) reply(process);
          return settle();
        case "ready":
          exits.set(pid, process.exited.promise);
          return started.resolve(pid);
        case "refused":
          return refuse(data.message);
        case "exit":
          return finish(pid, data.code);
      }
    });
    worker.onerror = guard((event: ErrorEvent) => {
      event.preventDefault();
      refuse(event.message || "its Worker failed to load");
    });
    return started.promise;
  },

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
function finish(pid: number, code: number) {
  const process = processes.get(pid);
  if (!process) return;
  processes.delete(pid);
  process.worker.terminate();
  kernel.exit(pid);
  process.exited.resolve(code);
  settle();
}

function reply(process: Process) {
  Atomics.store(process.state, 0, REPLIED);
  Atomics.notify(process.state, 0);
}

/** Moves data until nothing changes. Any I/O can unblock a guest and the other way round. */
function settle() {
  for (let progress = true; progress; ) {
    progress = false;
    for (let pid; (pid = kernel.nextCompletion()) !== 0; progress = true) {
      const process = processes.get(pid)!;
      kernel.takeReply(process.message);
      reply(process);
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
  for (const { worker } of processes.values()) worker.terminate();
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
