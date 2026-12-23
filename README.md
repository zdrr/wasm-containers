# wasm-containers

Runs WebAssembly programs in an isolated container inside a browser tab. The kernel (filesystem, processes, pipes, WASI syscalls) is Rust compiled to WASM. Each process gets its own Worker.

This is the hello world stage: it runs unmodified `wasm32-wasip1` binaries. It can't compile Rust or run JavaScript yet; see [docs/ROADMAP.md](docs/ROADMAP.md).

```ts
import { Container } from "@wasm-containers/container";

const c = await Container.boot({ files: { "/bin/hello": helloWasm, "/etc/name": "world" } });
const p = await c.spawn("/bin/hello", ["/etc/name"]);
await p.stdout.text(); // "hello world\n"
await p.exit; //          0
```

## Run it

You need [rustup](https://rustup.rs) and Node 22.12 or newer. `rust-toolchain.toml` makes rustup install the right compiler and WASM targets.

```sh
npm install
npm run dev                       # builds the WASM, then serves the demo
```

Tests:

```sh
npx playwright install chromium   # once
npm test                          # Rust tests, type check, then browser tests
```

After changing Rust code, run `npm run build:wasm` and reload the page.

## Run your own program

```sh
rustc --target wasm32-wasip1 -O main.rs -o main.wasm
```

Write the bytes into the container with `boot({ files })` or `writeFile`, then `spawn` the path.

## Hosting

The page must be cross-origin isolated, so your server has to send these headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

New to the code? Start with [docs/HANDOFF.md](docs/HANDOFF.md).
