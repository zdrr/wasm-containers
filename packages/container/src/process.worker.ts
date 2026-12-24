/** Runs one guest program. The guest only sees the imports in `wasi.ts` and `process-api.ts`. */
import { processApi } from "./process-api.ts";
import { MAX_DATA, Op } from "./abi.ts";
import { SyscallChannel } from "./channel.ts";
import type { FromProcess, ProcessInit } from "./protocol.ts";
import { createWasi, type WasiImports } from "./wasi.ts";

const WASI = "wasi_snapshot_preview1";

const post = (message: FromProcess) => self.postMessage(message);

self.onmessage = (event: MessageEvent<ProcessInit>) => void run(event.data);

async function run(init: ProcessInit) {
  const { channel: buffer, module, args, env, thread } = init;
  const syscall: FromProcess = { type: "syscall" };
  const channel = new SyscallChannel(buffer, () => post(syscall));

  let memory = init.memory;
  const wasi = createWasi({ channel, args, env, exit }, () => {
    if (!memory) throw new Error("the program called WASI before it finished loading");
    return memory;
  });

  const imports = Object.assign(Object.create(null), {
    [WASI]: wasi, ...processApi(init, channel, () => memory!),
  });
  if (memory) imports.env = Object.assign(Object.create(null), { memory });
  try {
    checkImports(module, imports);
  } catch (error) {
    return post({ type: "refused", message: messageOf(error) });
  }

  // Report readiness before instantiating: that can already run guest code, and the page needs a
  // process it can kill if that code never returns.
  if (!thread) post({ type: "ready" });
  try {
    const { exports } = await WebAssembly.instantiate(module, imports);
    if (thread) {
      if (typeof exports.wasi_thread_start !== "function") throw Error("missing wasi_thread_start");
      exports.wasi_thread_start(thread.id, thread.arg);
      return post({ type: "returned" });
    }
    if (!(exports.memory instanceof WebAssembly.Memory)) throw new Error("the program does not export its memory");
    if (typeof exports._start !== "function") throw new Error("the program has no _start; is it a wasm32-wasip1 binary?");
    memory = exports.memory;
    exports._start();
  } catch (error) {
    const text = new TextEncoder().encode(`wasm trap: ${messageOf(error)}\n`).subarray(0, MAX_DATA);
    channel.payload.set(text);
    channel.call(Op.FdWrite, [2], text.length);
    exit(134);
  }
  exit(0);
}

/** Guests get exactly the WASI functions we list. Anything else is refused by name. */
function checkImports(module: WebAssembly.Module, imports: Record<string, WasiImports>) {
  const unknown = WebAssembly.Module.imports(module)
    .filter(({ module, name, kind }) => !Object.hasOwn(imports, module) || !Object.hasOwn(imports[module]!, name) || kind !== (module === "env" ? "memory" : "function"))
    .map(({ module, name, kind }) => `${module}.${name} (${kind})`);
  if (unknown.length > 0) throw new Error(`the program asks for things a container does not provide: ${unknown.join(", ")}`);
}

/**
 * Parks the Worker until the kernel terminates it. Throwing instead would hand control back to the
 * guest, which can catch JavaScript exceptions and keep running.
 */
function exit(code: number): never {
  post({ type: "exit", code: code & 0xff });
  const forever = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(forever, 0, 0);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
