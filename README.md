# wasm-containers

Runs WebAssembly programs in an isolated container inside a browser tab. The kernel (filesystem, processes, pipes, WASI syscalls) is Rust compiled to WASM. Each process gets its own Worker.

The demo runs JavaScript in QuickJS-NG and compiles Rust in the browser. It can run Rust unit tests, show compiler warnings and build a locked Cargo project using serde derive.

```ts
import { Container } from "@wasm-containers/container";

const c = await Container.boot({ files: { "/bin/hello": helloWasm, "/etc/name": "world" } });
const p = await c.spawn("/bin/hello", ["/etc/name"]);
await p.stdout.text(); // "hello world\n"
await p.exit; //          0
```

See the [SDK examples](docs/examples.md) to merge files, run JavaScript, check a Rust exercise or save an editor draft.

## Run it

You need [rustup](https://rustup.rs) and Node 22.12 or newer. `rust-toolchain.toml` makes rustup install the right compiler and WASM targets.

```sh
npm ci
npm start                         # builds and serves the demo at http://localhost:4173
```

Open [the demo](http://localhost:4173), expand **Run JavaScript or Rust**, choose a job, edit the source and click **Run**. Use **Stop** to terminate a running process and its descendants. Stop the server with Ctrl+C.

- **JavaScript** runs a file in QuickJS inside WASM. The script can use the container filesystem. Browser APIs, Node and npm packages are unavailable.
- **Rust** compiles `/hello.rs` with rustc 1.98.1 and runs the generated WASI program. **Unit tests** uses `--test`. A failed assertion traps and returns 134 in this build. **Warnings** uses the compiler's diagnostics and omits linking.
- **Cargo** runs `cargo test --locked --offline` on [the serde example](examples/serde). The first build can take several minutes. Cargo reports failed jobs with exit code 101.
- **Pipe between guests** runs a guest that connects two child processes, waits for them and terminates an infinite loop.

The first setup needs network access. npm installs the WASM compiler and Cargo. The build downloads a checksum-pinned QuickJS release and uses host `cargo vendor --locked` to fetch crate sources. Run `npm run vendor` after changing the example dependencies or lockfile. The first Rust job downloads about 222 MiB from the demo server. Use a desktop browser with several GiB of free memory.

For development, use `npm run dev` for live reload (normally at `http://localhost:5173`). Both Vite servers send the isolation headers below. The built preview also sets a Content Security Policy.

Tests:

```sh
npx playwright install chromium firefox webkit  # once
npm test                          # Rust tests, type check, then browser tests
```

After changing Rust code, run `npm run build:wasm` and reload the page.

## Run your own program

```sh
rustc --target wasm32-wasip1 -O main.rs -o main.wasm
```

Write the bytes into the container with `boot({ files })` or `writeFile`, then `spawn` the path.

## Save files across reloads

The default filesystem is ephemeral. Use a named snapshot and await `sync()` before disposing or reloading.

```ts
const c = await Container.boot({ storage: "my-project", memoryBytes: 128 * 1024 ** 2 });
await c.writeFile("/src/example.js", "console.log(42)");
await c.sync();
c.dispose();

const restored = await Container.boot({ storage: "my-project" });
console.log(await restored.readText("/src/example.js"));
restored.dispose();
```

Snapshots include files and directories, including changes made by guests. They use OPFS with an IndexedDB fallback where OPFS writes are unavailable. Processes, open handles and timestamps are transient. Use one writer per name. The last completed save wins.

## Hosting

To host the built demo elsewhere, serve `apps/demo/dist` over HTTPS or localhost. Send these headers on the page and Worker scripts:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

## How it works

Each container has a [kernel Worker](packages/container/src/kernel.worker.ts) that owns the [Rust kernel](crates/kernel/src/lib.rs). Each guest thread has its own [Worker](packages/container/src/process.worker.ts) and shared memory channel. When a pipe read or write blocks, only the calling thread sleeps. The kernel Worker retries pending calls as events arrive.

The host identifies a process by its Worker. Keep the import objects in [wasi.ts](packages/container/src/wasi.ts) and [process-api.ts](packages/container/src/process-api.ts) free of prototype properties. Guest JavaScript runs inside QuickJS in WASM. Run `node scripts/tools.mjs --imports` to inspect the toolchain's imports.

The [syscall reference](crates/kernel/src/abi.rs) describes the messages handled by [syscalls.rs](crates/kernel/src/syscalls.rs). Keep the [TypeScript definitions](packages/container/src/abi.ts) in sync and bump `ABI_VERSION` in both files for incompatible changes.

## Current limits

- The SDK defaults to 256 MiB of linear memory per process and a 256 MiB filesystem. There is no combined memory limit across processes. Cancelling a spawn during compilation requires disposing the container.
- Drain stdout and stderr concurrently. Each pipe buffers about 1 MiB before writes block.
- Relative paths start at `/`. Links and a per-process working directory are unsupported. The [pipeline example](guests/src/bin/pipeline.rs) uses guest process imports because standard WASI Rust lacks `std::process::Command`.
- Guests have no network access. Cargo requires vendored sources. Live dependency resolution, Git dependencies, doc tests and Clippy are unavailable in the browser.
- [CI](.github/workflows/test.yml) covers Chromium, Firefox and WebKit. Safari on Apple hardware and mobile browsers still need testing.
