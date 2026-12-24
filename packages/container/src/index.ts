import type { BootOptions, FileContents, FromKernel, KernelApi, Method } from "./protocol.ts";

export type { BootOptions, FileContents } from "./protocol.ts";

/** `code` is an errno name such as `ENOENT`, or `ENOEXEC` when a program was refused. */
export class ContainerError extends Error {
  override readonly name = "ContainerError";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface SpawnOptions {
  env?: Record<string, string>;
  /** Text or bytes to feed the process, or `"pipe"` to write through `process.stdin`. */
  stdin?: "pipe" | { data: FileContents };
}

/** How much unread output the page holds before the process has to wait. */
const OUTPUT_BUFFER_BYTES = 1024 * 1024;

type Call = <M extends Method>(method: M, ...params: Parameters<KernelApi[M]>) => Promise<ReturnType<KernelApi[M]>>;

/** An isolated filesystem and the processes running on it. Containers share nothing. */
export class Container {
  readonly #worker: Worker;
  readonly #pending = new Map<number, PromiseWithResolvers<unknown>>();
  #nextId = 1;
  #failure: ContainerError | undefined;

  private constructor() {
    this.#worker = new Worker(new URL("./kernel.worker.ts", import.meta.url), { type: "module" });
    this.#worker.onmessage = ({ data }: MessageEvent<FromKernel>) => this.#receive(data);
    this.#worker.onerror = (event) => this.#fail(new ContainerError("EIO", `kernel Worker failed: ${event.message || "could not load"}`));
  }

  static async boot(options: BootOptions = {}): Promise<Container> {
    if (!globalThis.crossOriginIsolated) {
      throw new ContainerError(
        "ENOTSUP",
        "Containers need a cross-origin isolated page. Serve it over HTTPS or localhost with " +
          "`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.",
      );
    }
    const container = new Container();
    try {
      await container.#call("boot", options);
      return container;
    } catch (error) {
      container.dispose();
      throw error;
    }
  }

  /** Starts a `wasm32-wasip1` program from the container's filesystem. */
  async spawn(path: string, args: string[] = [], options: SpawnOptions = {}): Promise<Process> {
    const { env = {}, stdin } = options;
    const pid = await this.#call("spawn", { path, args, env, stdin: stdin !== undefined });
    const process = new Process(pid, this.#call);
    if (typeof stdin === "object") void process.feed(stdin.data);
    return process;
  }

  writeFile(path: string, contents: FileContents): Promise<void> {
    return this.#call("writeFile", path, contents);
  }

  readFile(path: string): Promise<Uint8Array> {
    return this.#call("readFile", path);
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path));
  }

  mkdir(path: string): Promise<void> {
    return this.#call("mkdir", path);
  }

  /** Atomically save the current files and directories to the configured browser snapshot. */
  sync(): Promise<void> {
    return this.#call("sync");
  }

  processes(): Promise<{ pid: number; name: string }[]> {
    return this.#call("processes");
  }

  /** Stops every process and frees the container. Anything still waiting on it rejects. */
  dispose(): void {
    this.#fail(new ContainerError("ECANCELED", "the container was disposed"));
  }

  readonly #call: Call = (method, ...params) => {
    if (this.#failure) return Promise.reject(this.#failure);
    const id = this.#nextId++;
    const pending = Promise.withResolvers<unknown>();
    this.#pending.set(id, pending);
    this.#worker.postMessage({ id, method, params });
    return pending.promise as Promise<any>;
  };

  #receive(message: FromKernel) {
    if (message.type === "crash") {
      return this.#fail(new ContainerError("EIO", `the kernel crashed: ${message.message}`));
    }
    const pending = this.#pending.get(message.id);
    this.#pending.delete(message.id);
    if (message.type === "result") pending?.resolve(message.value);
    else pending?.reject(new ContainerError(message.error.code, message.error.message));
  }

  #fail(error: ContainerError) {
    if (this.#failure) return;
    this.#failure = error;
    this.#worker.terminate();
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}

export class Process {
  readonly pid: number;
  readonly stdout: Output;
  readonly stderr: Output;
  /** Only useful when spawned with `stdin: "pipe"`. Close it to signal end of input. */
  readonly stdin: WritableStream<FileContents>;
  /** The exit code: 134 after a trap or panic, 137 when killed. */
  readonly exit: Promise<number>;
  readonly #call: Call;

  /** @internal */
  constructor(pid: number, call: Call) {
    this.pid = pid;
    this.#call = call;
    this.stdout = new Output(pid, 1, call);
    this.stderr = new Output(pid, 2, call);
    this.stdin = new WritableStream({
      write: (chunk) => call("writeInput", pid, typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk),
      close: () => call("closeInput", pid),
      abort: () => call("closeInput", pid),
    });
    this.exit = call("wait", pid);
    // Not awaiting `exit` is fine; disposing the container shouldn't then log an error.
    this.exit.catch(() => {});
  }

  /** Stops the process immediately, even in an infinite loop. */
  kill(): Promise<void> {
    return this.#call("kill", this.pid);
  }

  /** @internal Writes all of stdin. A program is free to exit without reading it. */
  async feed(data: FileContents): Promise<void> {
    const writer = this.stdin.getWriter();
    await Promise.allSettled([writer.write(data), writer.close()]);
  }
}

/** A process's stdout or stderr. Read it once, either as a stream or with `text`/`bytes`. */
export class Output {
  readonly stream: ReadableStream<Uint8Array>;

  /** @internal */
  constructor(pid: number, fd: 1 | 2, call: Call) {
    this.stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const chunk = await call("readOutput", pid, fd);
          if (chunk.length === 0) controller.close();
          else controller.enqueue(chunk);
        },
        cancel: () => call("closeOutput", pid, fd),
      },
      new ByteLengthQueuingStrategy({ highWaterMark: OUTPUT_BUFFER_BYTES }),
    );
  }

  async bytes(): Promise<Uint8Array> {
    return new Uint8Array(await new Response(this.stream as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());
  }

  text(): Promise<string> {
    return new Response(this.stream as ReadableStream<Uint8Array<ArrayBuffer>>).text();
  }
}
