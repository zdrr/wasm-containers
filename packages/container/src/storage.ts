import type { Kernel } from "./kernel.ts";

// Guest paths stay inside the snapshot. Only the page chooses a storage name.
export type Snapshot = { key: string; handle?: FileSystemFileHandle; fallback?: boolean };
export async function openSnapshot(name: string) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(name)) throw Error("invalid storage name");
  const store: Snapshot = { key: new URL("/.wasm-containers/" + name, location.origin).href };
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("wasm-containers", { create: true });
    store.handle = await dir.getFileHandle(name + ".v1", { create: true });
  } catch (error) {
    if (!(error instanceof DOMException && ["UnknownError", "NotSupportedError"].includes(error.name))) throw error;
  }
  return store;
}

// Some WebKit storage backends expose OPFS but cannot write files.
// Use an IndexedDB transaction for the same binary snapshot on those backends.
async function backup(key: string, value?: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("wasm-containers-v1", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("snapshots");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise<ArrayBuffer | undefined>((resolve, reject) => {
      const tx = db.transaction("snapshots", value ? "readwrite" : "readonly");
      const store = tx.objectStore("snapshots");
      const read = value ? undefined : store.get(key);
      if (value) store.put(value.buffer, key);
      tx.oncomplete = () => resolve(read?.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function restore(kernel: Kernel, store: Snapshot, quota: number) {
  const file = await store.handle?.getFile();
  if (file && file.size > quota * 2 + 4) throw Error("snapshot exceeds quota");
  const buffer = file?.size ? await file.arrayBuffer() : await backup(store.key);
  store.fallback = !store.handle || (!file?.size && !!buffer);
  if (!buffer) return;
  if (buffer.byteLength > quota * 2 + 4) throw Error("snapshot exceeds quota");
  const data = new DataView(buffer);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pos = 0;
  const word = () => {
    const n = data.getUint32(pos, true);
    pos += 4;
    return n;
  };
  if (word() !== 1) throw Error("invalid snapshot version");
  const path: string[] = [];
  while (pos < buffer.byteLength) {
    const length = word();
    if (length === 0) {
      if (!path.pop()) throw Error("invalid directory");
      continue;
    }
    const name = decoder.decode(new Uint8Array(buffer, pos, length));
    if (!name || name.includes("/") || name === "." || name === "..") throw Error("invalid filename");
    pos += length;
    const size = word();
    const full = [...path, name].join("/");
    if (size === 0xffffffff) {
      kernel.mkdir(full);
      path.push(name);
    } else {
      kernel.writeFile(full, new Uint8Array(buffer, pos, size));
      pos += size;
    }
  }
  if (path.length) throw Error("truncated snapshot");
}

export async function save(store: Snapshot, bytes: Uint8Array<ArrayBuffer>) {
  if (store.handle && !store.fallback) {
    const stream = await store.handle.createWritable();
    await stream.write(bytes);
    await stream.close();
    const size = (await store.handle.getFile()).size;
    if (size === bytes.length) return;
    if (size !== 0) throw Error("snapshot write incomplete");
    // Windows WebKit can acknowledge close() while leaving the file empty.
  }
  await backup(store.key, bytes);
  store.fallback = true;
}
