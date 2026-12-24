# Browser container examples

These examples use the local `@wasm-containers/container` workspace package and the demo's WASM binaries. The page fetches each executable and copies it into the container. A path like `/bin/cat` in `spawn()` refers to that copy.

## Try an example

1. Follow the [setup instructions](../README.md#run-it) and run `npm run dev` from the repository root. The demo server sets the [required isolation headers](../README.md#hosting).
2. Create `apps/demo/src/examples.ts` with the shared code below. Append one example from this page.
3. Open the demo, then run `await import("/src/examples.ts")` in the browser console. Reload the page before trying another example so the browser runs the module again.

```ts
import { Container, type Process } from "@wasm-containers/container";

async function loadWasm(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load ${url} (HTTP ${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

async function collect(process: Process) {
  const [stdout, stderr, code] = await Promise.all([
    process.stdout.text(),
    process.stderr.text(),
    process.exit,
  ]);
  return { stdout, stderr, code };
}
```

`collect` reads both output pipes while the program runs. Waiting for exit first can leave the program blocked on a full pipe. For large outputs, consume `stdout.stream` and `stderr.stream` incrementally.

## Merge two CSV files

An import screen can combine a header and rows locally. This example uses the [cat guest](../guests/src/bin/cat.rs) to copy the files to stdout in argument order.

```ts
const c = await Container.boot({
  files: {
    "/bin/cat": await loadWasm("/bin/cat.wasm"),
    "/header.csv": "name,score\n",
    "/rows.csv": "Ada,10\nLin,8\n",
  },
});
try {
  const result = await collect(await c.spawn("/bin/cat", ["/header.csv", "/rows.csv"]));
  if (result.code !== 0) throw new Error(result.stderr);
  console.log(result.stdout); // One header followed by two rows
} finally {
  c.dispose();
}
```

For a tool that reads standard input, pass `{ stdin: { data: "Ada,10\n" } }` as the third argument to `spawn()` and use an empty argument list with `cat`.

## Run a JavaScript playground

Pass the editor contents to QuickJS as a file. The script runs in WASM and can access files in its container. Keep secrets out of that filesystem.

```ts
const source = "console.log([3, 5, 8].reduce((a, b) => a + b), typeof fetch)";
const c = await Container.boot({
  files: { "/bin/qjs": await loadWasm("/tools/qjs.wasm"), "/main.js": source },
});
try {
  const script = await c.spawn("/bin/qjs", ["/main.js"]);
  const result = await collect(script);
  console.log(result); // { stdout: "16 undefined\n", stderr: "", code: 0 }
} finally {
  c.dispose();
}
```

For a **Stop** button, call `await script.kill()` while the script runs. Even an infinite loop can be stopped. A killed process exits with code 137.

## Check a Rust exercise

Compile the exercise and run its tests as separate processes. This lets a learning app distinguish compiler diagnostics from a failed assertion. The [demo helpers](../apps/demo/src/jobs.ts) install the compiler and standard library and configure memory for LLVM. The first run downloads about 222 MiB.

```ts
import { installRust, rustEnv, rustLimits } from "./jobs.ts";

const c = await Container.boot(rustLimits);
try {
  await installRust(c);
  await c.writeFile("/exercise.rs", `
    fn double(n: i32) -> i32 { n * 2 }
    #[test] fn doubles_three() { assert_eq!(double(3), 6); }
  `);
  const args = ["/exercise.rs", "--edition=2021", "--test", "-o", "/tests.wasm"];
  const build = await collect(await c.spawn("/bin/rustc", args, { env: rustEnv }));
  if (build.code !== 0) {
    console.error("Compilation failed", build.stderr);
  } else {
    const tests = await collect(await c.spawn("/tests.wasm"));
    console.log(tests); // stdout includes "1 passed", code is 0
  }
} finally {
  c.dispose();
}
```

Change the expected value to `7` to see a failing test. An assertion failure exits with code 134 in this WASI build.

## Save and reopen an editor draft

Use a stable storage name for each project. Save with `sync()` before closing the editor. The second boot below can also happen after a page reload on the same origin.

```ts
const storage = "example-draft";
const editor = await Container.boot({ storage });
try {
  await editor.writeFile("/main.js", "console.log('draft')");
  await editor.sync();
} finally {
  editor.dispose();
}

const reopened = await Container.boot({ storage });
try {
  console.log(await reopened.readText("/main.js")); // console.log('draft')
} finally {
  reopened.dispose();
}
```

Snapshots save the entire filesystem, including installed tools. Keep large toolchains in a separate temporary container if you only need to save source files.
