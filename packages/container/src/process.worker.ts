/** Runs one guest program. The guest only ever sees the functions in `wasi.ts`. */
import { MAX_DATA, Op } from "./abi.ts";
import { SyscallChannel } from "./channel.ts";
import type { FromProcess, ProcessInit } from "./protocol.ts";
import { createWasi, type WasiImports } from "./wasi.ts";

const WASI = "wasi_snapshot_preview1";

const post = (message: FromProcess) => self.postMessage(message);

self.onmessage = (event: MessageEvent<ProcessInit>) => void run(event.data);

async function run({ channel: buffer, program, args, env }: ProcessInit) {
  const syscall: FromProcess = { type: "syscall" };
  const channel = new SyscallChannel(buffer, () => post(syscall));

  let memory: WebAssembly.Memory | undefined;
  const wasi = createWasi({ channel, args, env, exit }, () => {
    if (!memory) throw new Error("the program called WASI before it finished loading");
    return memory;
  });

  let module: WebAssembly.Module;
  try {
    module = await WebAssembly.compile(program);
    checkImports(module, wasi);
  } catch (error) {
    return post({ type: "refused", message: messageOf(error) });
  }

  // Report readiness before instantiating: that can already run guest code, and the page needs a
  // process it can kill if that code never returns.
  post({ type: "ready" });
  try {
    const imports = Object.assign(Object.create(null), { [WASI]: wasi }) as WebAssembly.Imports;
    const { exports } = await WebAssembly.instantiate(module, imports);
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
function checkImports(module: WebAssembly.Module, wasi: WasiImports) {
  const unknown = WebAssembly.Module.imports(module)
    .filter(({ module, name, kind }) => module !== WASI || kind !== "function" || !Object.hasOwn(wasi, name))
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
