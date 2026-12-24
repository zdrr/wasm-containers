// Rewrite the single defined wasm32 memory before compilation. Imported memory
// is supplied separately and must be shared, bounded and named env.memory.
type Program = { module: WebAssembly.Module; shared?: WebAssembly.MemoryDescriptor };
const cache = new Map<string, Promise<Program>>();

export async function compile(bytes: Uint8Array<ArrayBuffer>, pages: number): Promise<Program> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const key = pages + ":" + hash.join(".");
  let result = cache.get(key);
  if (!result) {
    result = build(bytes, pages);
    cache.set(key, result);
    if (cache.size > 16) cache.delete(cache.keys().next().value!);
    result.catch(() => { if (cache.get(key) === result) cache.delete(key); });
  }
  return result;
}

function leb(n: number): number[] {
  return n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)];
}

async function build(bytes: Uint8Array<ArrayBuffer>, pages: number): Promise<Program> {
  let pos = 8;
  const uint = () => {
    let n = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const b = bytes[pos++];
      if (b === undefined || (shift === 28 && b > 15)) break;
      n += (b & 127) * 2 ** shift;
      if (b < 128) return n;
    }
    throw Error("invalid wasm integer");
  };
  let shared: WebAssembly.MemoryDescriptor | undefined;
  let defined = false;
  while (pos < bytes.length) {
    const id = bytes[pos++];
    const start = pos;
    const size = uint();
    const end = pos + size;
    if (end > bytes.length) throw Error("invalid wasm section");
    if (id === 2 && uint() > 0) {
      // Only accept the WASI threads convention of a leading memory import.
      for (let i = 0; i < 2; i++) {
        const length = uint();
        pos += length;
      }
      if (bytes[pos++] === 2 && uint() === 3) {
        const initial = uint(), maximum = Math.min(uint(), pages);
        if (initial > maximum) throw Error("initial memory exceeds quota");
        shared = { initial, maximum, shared: true };
      }
    }
    if (id === 5) {
      if (defined || shared || uint() !== 1) throw Error("expected one memory");
      defined = true;
      const flags = uint();
      if (flags > 1) throw Error("unsupported memory type");
      const initial = uint(), maximum = flags ? Math.min(uint(), pages) : pages;
      if (pos !== end || initial > maximum) throw Error("invalid memory or initial memory exceeds quota");
      const body = [1, 1, ...leb(initial), ...leb(maximum)];
      const prefix = [...leb(body.length), ...body];
      const result = new Uint8Array(start + prefix.length + bytes.length - end);
      result.set(bytes.subarray(0, start));
      result.set(prefix, start);
      result.set(bytes.subarray(end), start + prefix.length);
      bytes = result;
      pos = start + prefix.length;
      continue;
    }
    pos = end;
  }
  const module = await WebAssembly.compile(bytes);
  const memories = WebAssembly.Module.imports(module).filter(i => i.kind === "memory");
  if (memories.length !== Number(!!shared) || memories.some(i => i.module !== "env" || i.name !== "memory"))
    throw Error("unsupported imported memory: " + memories.map(i => i.module + "." + i.name).join(", "));
  return { module, shared };
}
