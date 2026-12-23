# Roadmap

The goal is to run dev jobs (compile, test, lint) in the browser without giving them access to the page. Rust comes first, then JavaScript through Bun.

Third-party claims below come from project docs and READMEs read in December 2026. None of those projects has been run on this kernel.

## 0. Hello world: done

Unmodified `wasm32-wasip1` programs run in isolation. Details are in [HANDOFF.md](HANDOFF.md).

## 1. Prove `rustc` runs

Do this next. It is the biggest unknown for the Rust goal, and it decides how much of step 2 is urgent.

1. Pick a compiler build and list its imports:

   | Candidate | Runs as | Good | Watch out |
   | --- | --- | --- | --- |
   | [Sabi](https://github.com/iamacoffeepot/sabi) | `wasm32-wasip1` | No threads or host callbacks, so it may run on today's kernel. Handles proc macros. MIT or Apache-2.0. | Release candidate, one small project |
   | [rubrc](https://github.com/oligamiq/rubrc) | Browser Worker | Includes Cargo and clang | No external dependencies or proc macros |
   | [browser_wasi_shim's `rustc` example](https://github.com/bjorn3/browser_wasi_shim) | `wasm32-wasip1-threads` | The original that others build on | Needs threads |

2. Load it and its standard library into a container and compile `hello.rs`.
3. Fix what breaks. Likely suspects are the working directory, `poll_oneoff` and links.
4. Cache compiled modules, keyed by file contents, so the compiler isn't recompiled on every spawn.

**Done when** a container compiles `hello.rs` and then runs the result.

**Decision:** if Sabi works, threads can wait. If not, add them: a shared imported memory, `wasi.thread-spawn`, and one Worker per thread.

## 2. Processes and storage

- Let guests spawn, wait, pipe and kill. Use the `runtime_proc` names and semantics from [bun-wasm's host ABI](https://github.com/waffle-computer/bun-wasm/blob/main/docs/host-abi.md), so step 5 needs less glue.
- Wait on pipes in `poll_oneoff`.
- Limit guest memory, by capping the maximum in the module before compiling it.
- Keep files across reloads with OPFS.
- Run the tests in Firefox and Safari, and set up CI.
- If compiling is slow, measure syscalls first. Options are caching file reads in the process Worker, or sharing the kernel's memory with every Worker.

**Done when** one guest pipes data to another, files survive a reload, and all three browsers pass.

## 3. Rust tests and lints

- Build with `rustc --test` and run the test binary as a second process.
- Look for a Clippy build. If there is none, the compiler's own warnings are the first version of linting.

**Done when** a failing Rust test shows up as a failing job with the right exit code.

## 4. Cargo

- Provide a Cargo that starts `rustc` through step 2's spawn.
- Fetch crates. Check whether crates.io allows cross-origin requests; if it doesn't, add a proxy with an allowlist.
- Run `build.rs` and proc macros as ordinary sandboxed guests.

**Done when** a project with `serde` and its derive macro builds and passes its tests.

## 5. JavaScript through Bun

**bun-wasm looks good enough to plan around.** [waffle-computer/bun-wasm](https://github.com/waffle-computer/bun-wasm) packages Bun 1.4.5 and is MIT-licensed. Its docs list `bun install`, `run`, `test`, `build`, `lint` and `check` as working, and it also answers to `node`, so **a separate Node fallback isn't needed**.

Before relying on it:

- **Use the QuickJS engine.** The default `browser` engine runs guest code on the page's own JavaScript engine, and its docs say isolation is not a goal. That breaks this project's main requirement.
- **Expect to build it yourself.** The published download is the `browser` engine.
- **It will be slow for heavy work.** Their own `next build` numbers are about 5 s native, 20 s on the `browser` engine and 70 s or more on the engines inside WASM.
- **It is pre-1.0,** has no releases or npm package, and appears to be mostly one person's work. Pin a commit.
- **It treats no engine as a security boundary.** Here the boundary is `wasi.ts`, so the functions added for Bun need the same hostile tests as the rest.

Work needed on this side:

1. The `runtime_proc` functions from step 2.
2. A loader for programs split into two modules, because the QuickJS engine links into Bun's memory at load time.
3. The network functions, with an allowlist, for `bun install`.

**Done when** `bun test` passes in a container and a script that calls `fetch` or `indexedDB` reaches nothing the container didn't provide.

**If it doesn't work out:** run plain QuickJS for scripts and simple test runners. That is not Node, but it keeps the isolation.

## Decision to make early: build or adopt

[Waffle](https://github.com/waffle-computer/kernel), the kernel under bun-wasm, already covers most of step 2 with the same basic design: one Worker per process, `Atomics.wait` for blocking calls, and unmodified WASI programs. It is MIT-licensed, on npm, and very active.

| | This kernel | Waffle |
| --- | --- | --- |
| Isolation | The main goal, small enough to audit | Processes share one runtime; review its boundary yourself |
| Features | Files and stdio | Processes, pipes, signals, storage, local network, a shell, Git, Bun |
| Kernel logic | Rust | Services implemented in the host |
| Control | Full | Depends on another early project |

Keep building this one if strict isolation or owning the stack is the point. Adopt Waffle if running dev jobs soon matters more. **Decide after step 1:** try the same compiler on both, before spending time on step 2.
