# Roadmap

The goal is to run development jobs in a browser tab without exposing the page to the program. The [handoff](HANDOFF.md) covers the architecture, ABI and outstanding limits. See [the README](../README.md) to run the demo.

## 0. WASI baseline

Unmodified `wasm32-wasip1` programs run in separate Workers. The Rust kernel provides the filesystem, descriptors, pipes and process table.

## 1. Compile and run Rust

The demo installs [wasi-rustc 1.98.1-10](https://www.npmjs.com/package/@ai-ecoverse/wasi-rustc/v/1.98.1-10), its matching standard library and a WASI [driver](../guests/src/bin/rustc-driver.rs). The browser compiles `/hello.rs` to `/hello.wasm` and runs it as a new process. Compiled modules are cached by file content and quota within each container.

Run `node scripts/tools.mjs --imports` after setup to list every import. The compiler needs shared `env.memory`, `wasi.thread-spawn`, WASI preview 1, and WASIX `fd_pipe` and `proc_spawn3`.

### Compiler and kernel choice

- The [Sabi nightly browser codec](https://github.com/iamacoffeepot/sabi/blob/nightly-2026-12-20/crates/sabi-web/src/lib.rs) fixes the target to `wasm32-unknown-unknown` and sets test mode to false. The packaged WASI compiler supports both the intended output and the standard test harness.
- A Node adapter trial with [Waffle](https://github.com/waffle-computer/kernel) runtime 0.0.211 and the same executable stopped at `unsupported import wasix_32v1.fd_pipe`. Keep the Rust kernel for this MVP. Revisit Waffle if its WASIX support changes.

## 2. Processes, storage and browsers

The [pipeline guest](../guests/src/bin/pipeline.rs) binds a producer's stdout to a consumer's stdin, uses `poll_oneoff`, waits and kills a child. Thread Workers have separate syscall channels. The host enforces a linear memory maximum before instantiation.

Named snapshots survive reload after `sync()`. OPFS works in the Chromium and Firefox tests. Windows Playwright WebKit uses an IndexedDB fallback. [CI](../.github/workflows/test.yml) runs all three engines. Actual Safari on Apple hardware still needs a run.

Next, measure syscall counts and time on a full build before changing the filesystem design. Add an aggregate memory budget and cancellation during compilation. Extend the process API as real programs need it.

## 3. Rust tests and warnings

The demo runs `rustc --test` and the generated test executable separately. Passing and failing tests are covered in [jobs.spec.ts](../tests/jobs.spec.ts). A failed assertion traps with status 134 in this WASI build. Linting uses rustc warnings with metadata-only output. A matching WASI Clippy package was unavailable.

## 4. Cargo

[WASI Cargo 0.99.0-6](https://www.npmjs.com/package/@ai-ecoverse/wasi-cargo/v/0.99.0-6) starts the compiler through WASIX. The [serde project](../examples/serde) runs `cargo test --locked --offline` in the container. Dependency build scripts and the derive macro run as child WASM programs.

The setup process uses Cargo's locked vendor operation and serves the resulting sources from the demo origin. Static crate archives allowed cross-origin reads in the setup check. The sparse index response lacked an allow-origin header. This MVP can build the prepared project without proxying arbitrary URLs. A future registry service should accept only explicitly allowed crate versions and validate checksums. Live dependency resolution, Git dependencies and doc tests remain open.

## 5. JavaScript

[QuickJS-NG v0.18.0](https://github.com/quickjs-ng/quickjs/releases/tag/v0.18.0) runs as a WASI executable. The demo supports editable scripts, console output, error reporting and termination. Tests check that `fetch`, `indexedDB` and `postMessage` are absent.

Bun is deferred. Reevaluate the WASM engine, split-module loading, child process compatibility and network policy before adding it. Guest scripts must stay inside WASM.
