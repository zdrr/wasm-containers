/** Messages between the page, the kernel Worker and process Workers. */

export type FileContents = string | Uint8Array;

export interface BootOptions {
  /** Files to create before anything runs, keyed by absolute path. */
  files?: Record<string, FileContents>;
  /** Filesystem quota in bytes. Defaults to 256 MiB. */
  fsBytes?: number;
  /** Restore this named browser snapshot before applying files. Save with sync(). */
  storage?: string;
  /** Per-process linear memory limit, including all its threads. Defaults to 256 MiB. */
  memoryBytes?: number;
  /** Initial reservation for imported thread memory, bounded by the module and memoryBytes. */
  sharedInitialBytes?: number;
}

export interface SpawnRequest {
  path: string;
  args: string[];
  env: Record<string, string>;
  /** Without a pipe the process sees an empty stdin. */
  stdin: boolean;
}

/** Operations the page can ask of the kernel Worker. */
export interface KernelApi {
  boot(options: BootOptions): void;
  writeFile(path: string, contents: FileContents): void;
  readFile(path: string): Uint8Array;
  mkdir(path: string): void;
  sync(): void;
  processes(): { pid: number; name: string }[];
  spawn(request: SpawnRequest): number;
  wait(pid: number): number;
  kill(pid: number): void;
  /** Resolves with the next chunk, or an empty one at end of file. */
  readOutput(pid: number, fd: 1 | 2): Uint8Array;
  closeOutput(pid: number, fd: 1 | 2): void;
  writeInput(pid: number, data: Uint8Array): void;
  closeInput(pid: number): void;
}

export type Method = keyof KernelApi;

export interface ApiRequest {
  id: number;
  method: Method;
  params: unknown[];
}

export interface ApiError {
  code: string;
  message: string;
}

export type FromKernel =
  | { type: "result"; id: number; value: unknown }
  | { type: "error"; id: number; error: ApiError }
  | { type: "crash"; message: string };

export interface ProcessInit {
  channel: SharedArrayBuffer;
  module: WebAssembly.Module;
  memory?: WebAssembly.Memory;
  control: SharedArrayBuffer;
  pid: number;
  parent: number;
  thread?: { id: number; arg: number };
  args: string[];
  env: Record<string, string>;
}

export interface Child {
  executable: string;
  argv: string[];
  env: Record<string, string>;
  fds: { parent: number; child: number }[];
}
export type Control =
  | { type: "thread"; arg: number }
  | { type: "spawn"; child: Child }
  | { type: "kill"; pid: number; signal: number }
  | { type: "wait"; pid: number };

export type FromProcess =
  | Control
  | { type: "returned" }
  | { type: "syscall" }
  | { type: "ready" }
  | { type: "refused"; message: string }
  | { type: "exit"; code: number };
