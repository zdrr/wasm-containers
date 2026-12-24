# Handoff

State of the project on 23 December 2026, for whoever opens it next. What to build next is in [ROADMAP.md](ROADMAP.md).

## What works

Unmodified `wasm32-wasip1` Rust programs run in a container with their own filesystem, arguments, environment, stdio, clocks and randomness.

| Goal | Proven by |
| --- | --- |
| An unmodified Rust binary prints and returns its exit code | `runs an unmodified WASI program` |
| Processes share files; containers don't | `processes share a filesystem and containers don't` |
| Unknown imports are refused | six `a program importing …` tests |
| `../` and wild pointers go nowhere | `hostile WASI calls are refused` |
| An infinite loop can be killed while the page stays responsive | `an infinite loop can be killed …` |

The suite now has 21 Rust tests and 29 Playwright cases per browser. The browser matrix uses Chromium, Firefox and WebKit. Test Safari on Apple hardware and phones separately.

The demo's **Run JavaScript or Rust** panel drives the real toolchain. See [the roadmap](ROADMAP.md) for the selection and [the README](../README.md) for setup.

## How it fits together

```
page                    kernel Worker                     process Worker (one per thread)
Container, Process ───► kernel.worker.ts ◄──────────────► process.worker.ts
  index.ts   messages     └ kernel.wasm      shared         └ guest.wasm
                            (Rust)           memory            calls wasi.ts
```

1. The guest calls a WASI function in `wasi.ts`.
2. `channel.ts` writes the request to shared memory, posts a message to the kernel Worker, and sleeps in `Atomics.wait`.
3. The kernel Worker copies the request into `kernel.wasm` and runs it.
4. When a call finishes, the Worker copies the reply back and wakes the guest. For `Blocked` it keeps that thread's channel in a pending map. The WASM adapter calls `Kernel::dispatch` because threads share a pid and can block independently.
5. After every event `settle()` retries blocked requests until nothing moves.

| Path | Contents |
| --- | --- |
| `crates/kernel` | Files, pipe data, descriptors and WASI syscall handling. No dependencies, no browser code, tested with `cargo test`. |
| `crates/kernel-wasm` | Exports the kernel to JavaScript. |
| `packages/container` | SDK, process and thread orchestration, import checks, module cache and persistent snapshots. |
| `apps/demo/src/jobs.ts` | Installs the compiler, Cargo, driver, sysroot and vendored files into a container. |
| `guests/src/bin/rustc-driver.rs` | WASI equivalent of the compiler package's shell wrapper. Adds sysroot and target defaults. |
| `guests` | Small programs used by the demo and the tests. |
| `apps/demo` | The demo page, and `tests.html`, which the browser tests drive. |

## Rules worth keeping

- **Review `wasi.ts`, `process-api.ts`, `modules.ts` and `process.worker.ts` together.** The guest sees only allowlisted imports and its own memory. Review every addition as a security change.
- **Keep the import objects free of prototypes.** `WebAssembly.instantiate` reads imports with a normal property lookup. With a plain object, a guest can import `constructor` and link against JavaScript's `Function`.
- **Never run guest JavaScript on the browser's own engine.** It would share a global scope with `fetch` and storage. JavaScript engines belong inside WASM.
- **The kernel never blocks.** Return `Blocked` and let `settle()` retry.
- **A process is identified by its Worker,** never by a pid in a message.
- **After an exit the guest must not run again.** `exit()` parks the Worker until it is terminated. Throwing would let a guest catch the exception and carry on.
- **Check quotas before allocating.** A guest can ask for a file of 2^60 bytes.
- **The kernel imports nothing.** A test enforces it.

## Decisions and their cost

| Decision | Why | Cost |
| --- | --- | --- |
| One kernel Worker per container | No locks, stable Rust, and containers can't affect each other | Every syscall crosses threads |
| WASI preview 1 | It is what Rust and today's browser builds of `rustc` target | No processes, threads or sockets in the standard |
| Files live in kernel memory | Simple and fast | Explicit snapshots copy the live tree, capped by 32-bit memory |
| No wasm-bindgen | The interface is about 20 functions | Pointers are handled by hand in `kernel.ts` |

Measured with `bench` in headless Chromium on a 2-core cloud machine, so treat it as rough:

| Operation | Result |
| --- | --- |
| Syscall round trip | about 43 µs |
| Sequential read | about 880 MiB/s |
| Create and write a small file | about 170 µs |

## Process and storage contracts

- Each container caches up to 16 compiled modules by content hash and memory cap. Each spawn still reads and hashes the executable. Every process gets fresh memory. Only its threads share it.
- `runtime_proc` exposes spawn, pipe, read, write, fd_kind, wait, kill and identity queries. Spawn accepts a UTF-8 JSON descriptor with an absolute executable, argv, env, and explicit stdio bindings. See `guests/src/bin/pipeline.rs`. Wait returns -6 until a child exits and consumes its status once. Signals 9 and 15 terminate a direct child. Signal 0 probes it. Parent exit stops descendants.
- The WASIX subset includes `fd_pipe`, `proc_spawn3` and `proc_join`. Cargo captures output in files. Proc macros communicate over pipes. Socket calls return ENOTSUP. The kernel Worker assigns process and thread identities and uses a separate control buffer per thread.
- `storage` opts into snapshots. Boot restores first and then applies seed files. Await `sync()` before reload. OPFS is preferred. Windows Playwright WebKit can acknowledge a write and leave a zero-byte file, so storage also supports IndexedDB. No guest receives a host storage handle.

## Known gaps

- There is no aggregate memory budget across processes. The SDK defaults to 256 MiB of linear memory per process and a 256 MiB filesystem. The demo raises these to 1 GiB and 512 MiB for LLVM, reserving 512 MiB initially for shared memories. The kernel permits 64 processes and the host permits 16 Workers per process.
- Threaded programs need a leading shared `env.memory` import. The socket, WASIX and process APIs are subsets. Standard unpatched WASI Rust still lacks `std::process::Command`.
- Relative path resolution starts at the root. WASIX chdir actions pass PWD to the child. Build scripts that rely on a true working directory can fail. There are no links. File descriptor bindings copy file offsets. Pipe bindings retain the same pipe.
- `poll_oneoff` checks descriptor readiness at 5 ms intervals while sleeping in the guest Worker. The kernel Worker never sleeps.
- A spawn in compilation can only be cancelled by disposing the container. Consume stdout and stderr concurrently because each has about 1 MiB of buffering.
- Guests have no network. Cargo uses locked sources collected at setup. There is no browser Clippy, rustdoc or JavaScript package manager.
- The project has no top-level licence. The demo serves separate notices for the third-party toolchain.

## Reference: the syscall format

Both directions use a 56-byte little-endian header, then up to 64 KiB of data:

```
request:  op u32 | data length u32 | 6 × u64 arguments | data
reply: errno u32 | data length u32 | 2 × u64 values    | (unused) | data
```

It is defined in `crates/kernel/src/abi.rs` and copied in `packages/container/src/abi.ts`. A Rust test fails if they differ. Raise `ABI_VERSION` in both when you change it.

| Operation | Arguments | Data | Returns |
| --- | --- | --- | --- |
| `FdRead` | fd, max, nonblocking | | data |
| `FdWrite` | fd, unused, nonblocking | bytes | count |
| `Pipe` | | | read fd (low 32 bits), write fd (high 32 bits) |
| `Poll` | fd, 1 for read or 2 for write | | available bytes (low 32 bits), hangup (bit 32) |
| `FdPread` | fd, max, offset | | data |
| `FdPwrite` | fd, offset | bytes | count |
| `FdSeek` | fd, delta, whence | | offset |
| `FdClose`, `FdSync` | fd | | |
| `FdFdstatGet`, `FdFilestatGet` | fd | | the WASI struct |
| `FdFdstatSetFlags` | fd, flags | | |
| `FdFilestatSetSize` | fd, size | | |
| `FdFilestatSetTimes` | fd, atime, mtime, flags | | |
| `FdPrestat` | fd | | directory name |
| `FdReaddir` | fd, max, cookie | | WASI entries |
| `FdRenumber` | from, to | | |
| `FdAllocate` | fd, offset, length | | |
| `PathOpen` | directory fd, oflags, rights, fdflags | path | fd |
| `PathCreateDirectory`, `PathRemoveDirectory`, `PathUnlinkFile` | directory fd | path | |
| `PathRename` | from fd, to fd, length of old path | old + new path | |
| `PathFilestatGet` | directory fd | path | the WASI struct |
| `PathFilestatSetTimes` | directory fd, atime, mtime, flags | path | |

To add an operation: add it to `abi.rs` and `abi.ts`, handle it in `syscalls.rs`, call it from `wasi.ts`, and test it in `crates/kernel/tests/kernel.rs`.
