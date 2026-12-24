// Install only data files. No third-party install scripts or native executables.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, readdirSync, copyFileSync, existsSync } from "node:fs";

const dest = "apps/demo/public/tools";
mkdirSync(dest, { recursive: true });
const qjs = dest + "/qjs.wasm";
const url = "https://github.com/quickjs-ng/quickjs/releases/download/v0.18.0/qjs-wasi.wasm";
const bytes = existsSync(qjs) ? readFileSync(qjs) : new Uint8Array(await (await fetch(url)).arrayBuffer());
if (createHash("sha256").update(bytes).digest("hex") !== "2c218412cb8b17e46ee91bea7556ec38f5b9b6bd6312fddd3ceeed14aa71eaaa")
  throw Error("QuickJS checksum mismatch");
writeFileSync(qjs, bytes);
if (!existsSync(dest + "/project.json")) await import("./vendor.mjs");
const paths = [];
for (const name of ["rustc","cargo"]) {
  const root = "node_modules/@ai-ecoverse/wasi-" + name;
  copyFileSync(root + "/LICENSE", dest + "/" + name + "-LICENSE.txt");
  if (name === "rustc") copyFileSync(root + "/THIRD-PARTY-NOTICES.md", dest + "/rustc-notices.md");
  for (const file of readdirSync(root, { recursive: true })) {
    const path = file.replaceAll("\\", "/");
    if (path !== "bin/" + name + ".wasm" && !/^lib\/.*\.(rlib|rmeta|a|o)$/.test(path)) continue;
    const target = dest + "/" + path;
    mkdirSync(target.slice(0, target.lastIndexOf("/")), { recursive: true });
    copyFileSync(root + "/" + file, target);
    paths.push(path);
  }
}
writeFileSync(dest + "/rust.json", JSON.stringify(paths.sort()));
if (process.argv.includes("--imports")) {
  for (const file of ["qjs.wasm", ...paths.filter(p => p.endsWith(".wasm"))]) {
    const module = new WebAssembly.Module(readFileSync(dest + "/" + file));
    console.log(file, WebAssembly.Module.imports(module).map(i => i.module + "." + i.name).join("\n"));
  }
}
