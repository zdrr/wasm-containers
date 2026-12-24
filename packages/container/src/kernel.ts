import { ABI_VERSION, Errno, HEADER_LEN, MESSAGE_LEN } from "./abi.ts";

interface KernelExports {
  memory: WebAssembly.Memory;
  abi_version(): number;
  kernel_init(fsBytes: bigint): void;
  panic_ptr(): number;
  panic_len(): number;
  set_time(now: bigint): void;
  alloc(length: number): number;
  dealloc(ptr: number, length: number): void;
  result_ptr(): number;
  result_len(): number;
  message_ptr(): number;
  syscall(pid: number, length: number): number;
  bind_stdio(parent: number, fd: number, child: number, to: number): number;
  spawn(name: number, length: number): number;
  exit(pid: number): void;
  snapshot(): number;
  processes(): void;
  host_read(pid: number, fd: number, max: number): number;
  host_write(pid: number, data: number, length: number): number;
  host_close(pid: number, fd: number): void;
  fs_write(path: number, pathLength: number, data: number, dataLength: number): number;
  fs_read(path: number, length: number): number;
  fs_mkdir(path: number, length: number): number;
}

const PENDING = -0x80000000;

export class KernelError extends Error {
  readonly code: string;

  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`);
    this.code = code;
  }
}

function errnoName(errno: number): string {
  return Object.entries(Errno).find(([, value]) => value === errno)?.[0] ?? `errno ${errno}`;
}

/** Typed access to the Rust kernel. Holds no state of its own. */
export class Kernel {
  readonly #exports: KernelExports;

  private constructor(exports: KernelExports) {
    this.#exports = exports;
  }

  static async load(url: URL, fsBytes: number): Promise<Kernel> {
    const response = await fetch(url);
    if (!response.ok) throw new KernelError("ENOENT", `could not load ${url}: HTTP ${response.status}`);
    // The kernel imports nothing, so a compromised kernel is as confined as a guest.
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    const exports = instance.exports as unknown as KernelExports;
    if (exports.abi_version() !== ABI_VERSION) {
      throw new KernelError("EINVAL", `kernel.wasm speaks ABI ${exports.abi_version()}, expected ${ABI_VERSION}; rebuild it`);
    }
    exports.kernel_init(BigInt(fsBytes));
    return new Kernel(exports);
  }

  get panicMessage(): string {
    const { panic_ptr, panic_len } = this.#exports;
    return new TextDecoder().decode(this.#bytes(panic_ptr(), panic_len()));
  }

  /** Runs a request from `channel` and returns whether a reply was written back to it. */
  syscall(pid: number, channel: Uint8Array): boolean {
    this.#tick();
    const message = this.#message();
    const length = new DataView(channel.buffer, channel.byteOffset).getUint32(4, true);
    const total = Math.min(HEADER_LEN + length, MESSAGE_LEN);
    message.set(channel.subarray(0, total));
    const reply = this.#exports.syscall(pid, total);
    if (reply === PENDING) return false;
    this.takeReply(channel);
    return true;
  }

  bindStdio(parent: number, fd: number, child: number, to: number) {
    this.#check(this.#exports.bind_stdio(parent, fd, child, to), "binding child stdio");
  }

  takeReply(channel: Uint8Array): void {
    const message = this.#message();
    const length = new DataView(message.buffer, message.byteOffset).getUint32(4, true);
    channel.set(message.subarray(0, HEADER_LEN + length));
  }

  spawn(name: string): number {
    return this.#withBytes([encode(name)], ([ptr], [length]) => this.#check(this.#exports.spawn(ptr!, length!), name));
  }

  exit(pid: number): void {
    this.#exports.exit(pid);
  }

  snapshot() {
    this.#check(this.#exports.snapshot(), "snapshot");
    return this.#result();
  }

  processes(): { pid: number; name: string }[] {
    this.#exports.processes();
    const lines = new TextDecoder().decode(this.#result()).split("\n").slice(0, -1);
    return lines.map((line) => {
      const space = line.indexOf(" ");
      return { pid: Number(line.slice(0, space)), name: line.slice(space + 1) };
    });
  }

  /** `null` while there is nothing to read; empty at end of file. */
  hostRead(pid: number, fd: number, max: number): Uint8Array<ArrayBuffer> | null {
    const result = this.#exports.host_read(pid, fd, max);
    if (result === PENDING) return null;
    this.#check(result, `reading fd ${fd} of process ${pid}`);
    return this.#result();
  }

  /** How many bytes were accepted; 0 while the pipe is full. */
  hostWrite(pid: number, data: Uint8Array): number {
    return this.#withBytes([data.subarray(0, MESSAGE_LEN - HEADER_LEN)], ([ptr], [length]) => {
      const result = this.#exports.host_write(pid, ptr!, length!);
      return result === PENDING ? 0 : this.#check(result, `writing to stdin of process ${pid}`);
    });
  }

  hostClose(pid: number, fd: number): void {
    this.#exports.host_close(pid, fd);
  }

  writeFile(path: string, data: Uint8Array): void {
    this.#tick();
    this.#withBytes([encode(path), data], ([p, d], [pathLength, dataLength]) =>
      this.#check(this.#exports.fs_write(p!, pathLength!, d!, dataLength!), path),
    );
  }

  readFile(path: string): Uint8Array<ArrayBuffer> {
    this.#withBytes([encode(path)], ([ptr], [length]) => this.#check(this.#exports.fs_read(ptr!, length!), path));
    return this.#result();
  }

  mkdir(path: string): void {
    this.#tick();
    this.#withBytes([encode(path)], ([ptr], [length]) => this.#check(this.#exports.fs_mkdir(ptr!, length!), path));
  }

  #tick(): void {
    this.#exports.set_time(BigInt(Date.now()) * 1_000_000n);
  }

  #check(result: number, detail: string): number {
    if (result < 0) throw new KernelError(errnoName(-result), detail);
    return result;
  }

  // Views are created on every use because growing the memory detaches old ones.
  #bytes(ptr: number, length: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.#exports.memory.buffer as ArrayBuffer, ptr >>> 0, length >>> 0);
  }

  #message(): Uint8Array {
    return this.#bytes(this.#exports.message_ptr(), MESSAGE_LEN);
  }

  #result(): Uint8Array<ArrayBuffer> {
    return this.#bytes(this.#exports.result_ptr(), this.#exports.result_len()).slice();
  }

  #withBytes<T>(inputs: Uint8Array[], use: (ptrs: number[], lengths: number[]) => T): T {
    const lengths = inputs.map((input) => input.length);
    const ptrs: number[] = [];
    try {
      for (const input of inputs) {
        const ptr = this.#exports.alloc(input.length);
        if (ptr === 0) throw new KernelError("ENOMEM", "the kernel is out of memory");
        ptrs.push(ptr);
        this.#bytes(ptr, input.length).set(input);
      }
      return use(ptrs, lengths);
    } finally {
      ptrs.forEach((ptr, i) => this.#exports.dealloc(ptr, lengths[i]!));
    }
  }
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
