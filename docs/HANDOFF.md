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

There are 20 Rust tests and 21 browser tests, all passing in Chromium 159 on Linux.

**Not tested:** Firefox, Safari, any phone, and installing the toolchain through rustup. The build was made with Ubuntu's `rustc` 1.97.1 because the build machine couldn't reach rustup's servers. If the pinned toolchain gives you trouble, look there first.

## How it fits together

```
page                    kernel Worker                     process Worker (one per process)
Container, Process ───► kernel.worker.ts ◄──────────────► process.worker.ts
  index.ts   messages     └ kernel.wasm      shared         └ guest.wasm
                            (Rust)           memory            calls wasi.ts
```

1. The guest calls a WASI function in `wasi.ts`.
2. `channel.ts` writes the request to shared memory, posts a message to the kernel Worker, and sleeps in `Atomics.wait`.
3. The kernel Worker copies the request into `kernel.wasm` and runs it.
4. If it finished, the reply is copied back and the guest wakes up. If it can't finish yet, the kernel returns `Blocked` and keeps the request.
5. After every event `settle()` retries blocked requests until nothing moves.

| Path | Contents |
| --- | --- |
| `crates/kernel` | All kernel logic. No dependencies, no browser code, tested with `cargo test`. |
| `crates/kernel-wasm` | Exports the kernel to JavaScript. |
| `packages/container` | The SDK, the two Workers and the WASI functions. |
| `guests` | Small programs used by the demo and the tests. |
| `apps/demo` | The demo page, and `tests.html`, which the browser tests drive. |

## Rules worth keeping

- **`wasi.ts` is the security boundary.** A guest can call what is in that object and nothing else. Review every addition as a security change.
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
| Files live in kernel memory | Simple and fast | Lost on reload, capped by 32-bit memory |
| No wasm-bindgen | The interface is about 20 functions | Pointers are handled by hand in `kernel.ts` |

Measured with `bench` in headless Chromium on a 2-core cloud machine, so treat it as rough:

| Operation | Result |
| --- | --- |
| Syscall round trip | about 43 µs |
| Sequential read | about 880 MiB/s |
| Create and write a small file | about 170 µs |

Large reads are fine. Many small calls are the thing to watch once a compiler runs here.

## Known gaps

- **Guest memory has no limit** below WASM's own 4 GiB. A hostile program can exhaust the tab's memory.
- **No guest-side processes.** Only the page can spawn, and `std::process::Command` fails.
- **No threads.** Programs built for `wasm32-wasip1-threads` are refused, because they import their memory.
- **The working directory is always `/`.** WASI preview 1 has no such concept.
- **`poll_oneoff` only handles timers.** Programs that wait on several descriptors get `ENOTSUP`.
- **No links.** Symlinks and hard links return `ENOTSUP`. Path lookup relies on there being none.
- **No network and no persistence.**
- **Programs are compiled on every spawn.** That is fine for 100 KB and too slow for a compiler.
- **`spawn` can't be cancelled while a program compiles.** Dispose the container instead.
- **Output has to be read.** A process waits once about 1 MB of its output is unread, as with a normal pipe.
- **No CI and no licence** have been set up.

## Reference: the syscall format

Both directions use a 56-byte little-endian header, then up to 64 KiB of data:

```
request:  op u32 | data length u32 | 6 × u64 arguments | data
reply: errno u32 | data length u32 | 2 × u64 values    | (unused) | data
```

It is defined in `crates/kernel/src/abi.rs` and copied in `packages/container/src/abi.ts`. A Rust test fails if they differ. Raise `ABI_VERSION` in both when you change it.

| Operation | Arguments | Data | Returns |
| --- | --- | --- | --- |
| `FdRead` | fd, max | | data |
| `FdWrite` | fd | bytes | count |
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
