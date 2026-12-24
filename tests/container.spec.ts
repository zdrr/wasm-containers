import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { module } from "./wasm.ts";

test.beforeEach(async ({ page }) => {
  await page.goto("/tests.html");
  await page.waitForFunction(() => "harness" in globalThis);
});

test("runs an unmodified WASI program", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const c = await harness.boot(["hello"], { "/etc/name": "world" });
    const p = await c.spawn("/bin/hello", ["/etc/name"]);
    return [await p.stdout.text(), await p.exit];
  });
  expect(result).toEqual(["hello world\n", 0]);
});

test("the Rust standard library works", async ({ page }) => {
  const result = await page.evaluate(async () => harness.run(await harness.boot(["selftest"]), "/bin/selftest"));
  expect(result).toEqual({ stdout: "selftest ok\n", stderr: "", code: 0 });
});

test("processes share a filesystem and containers don't", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const [a, b] = await Promise.all([harness.boot(["write", "cat"]), harness.boot(["cat"])]);
    await harness.run(a, "/bin/write", "/tmp/note", "from", "a");
    const same = await harness.run(a, "/bin/cat", "/tmp/note");
    const other = await harness.run(b, "/bin/cat", "/tmp/note");
    return { same, other, host: await a.readText("/tmp/note") };
  });
  expect(result.same.stdout).toBe("from a\n");
  expect(result.host).toBe("from a\n");
  expect(result.other.code).toBe(1);
  expect(result.other.stderr).toContain("NotFound");
});

test("an infinite loop can be killed while the page stays responsive", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const c = await harness.boot(["spin", "hello"]);
    const p = await c.spawn("/bin/spin");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const during = await harness.run(c, "/bin/hello");
    await new Promise((resolve) => setTimeout(resolve, 500));
    clearInterval(timer);
    const listed = (await c.processes()).map(({ name }) => name);
    await p.kill();
    return { code: await p.exit, output: await p.stdout.text(), ticks, during, listed, left: await c.processes() };
  });
  expect(result.code).toBe(137);
  expect(result.output).toBe("spinning\n");
  expect(result.during.stdout).toBe("hello world\n");
  expect(result.listed).toEqual(["/bin/spin"]);
  expect(result.left).toEqual([]);
  expect(result.ticks).toBeGreaterThan(20);
});

test("a blocked read wakes up when stdin arrives", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const c = await harness.boot(["cat"]);
    const p = await c.spawn("/bin/cat", [], { stdin: "pipe" });
    const input = p.stdin.getWriter();
    const output = p.stdout.stream.getReader();
    const seen = [];
    for (const text of ["one", "two"]) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await input.write(text);
      seen.push(new TextDecoder().decode((await output.read()).value));
    }
    await input.close();
    const fed = await c.spawn("/bin/cat", [], { stdin: { data: "given up front" } });
    const none = await harness.run(c, "/bin/cat");
    return { seen, code: await p.exit, fed: await fed.stdout.text(), none };
  });
  expect(result).toEqual({
    seen: ["one", "two"],
    code: 0,
    fed: "given up front",
    none: { stdout: "", stderr: "", code: 0 },
  });
});

test("large output survives backpressure", async ({ page }) => {
  const size = 5_000_000;
  const result = await page.evaluate(async (size) => {
    const c = await harness.boot(["fill"]);
    const p = await c.spawn("/bin/fill", [String(size)]);
    // Nobody reads yet, so the process has to stall instead of filling the page's memory.
    const early = await Promise.race([p.exit, new Promise((resolve) => setTimeout(resolve, 500, "waiting"))]);
    const bytes = await p.stdout.bytes();
    return { early, length: bytes.length, wrong: bytes.findIndex((byte, i) => byte !== i % 251), code: await p.exit };
  }, size);
  expect(result).toEqual({ early: "waiting", length: size, wrong: -1, code: 0 });
});

test("closing stdout early ends the writer instead of hanging it", async ({ page }) => {
  const code = await page.evaluate(async () => {
    const p = await (await harness.boot(["fill"])).spawn("/bin/fill", ["5000000"]);
    await p.stdout.stream.cancel();
    return p.exit;
  });
  expect(code).toBe(1);
});

test("a panic is reported and leaves the container usable", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const c = await harness.boot(["crash", "hello"]);
    return { crash: await harness.run(c, "/bin/crash"), after: await harness.run(c, "/bin/hello") };
  });
  expect(result.crash.code).toBe(134);
  expect(result.crash.stderr).toContain("this is supposed to happen");
  expect(result.crash.stderr).toMatch(/wasm trap: .*unreachable/i);
  expect(result.after.stdout).toBe("hello world\n");
});

test("many processes run at once", async ({ page }) => {
  const outputs = await page.evaluate(async () => {
    const c = await harness.boot(["hello"], { "/n": "many" });
    const runs = await Promise.all(Array.from({ length: 20 }, () => harness.run(c, "/bin/hello", "/n")));
    return runs.map((run) => run.stdout);
  });
  expect(outputs).toEqual(Array(20).fill("hello many\n"));
});

test.describe("isolation", () => {
  test("hostile WASI calls are refused", async ({ page }) => {
    const result = await page.evaluate(async () =>
      harness.run(await harness.boot(["escape"], { "/etc/name": "secret" }), "/bin/escape"),
    );
    expect(result.stdout).not.toContain("ALLOWED");
    expect(result.stdout.match(/refused/g)).toHaveLength(17);
    expect(result.code).toBe(0);
  });

  const refused: [string, Parameters<typeof module>[0]][] = [
    ["a web API", [{ module: "env", name: "fetch" }]],
    ["an unknown WASI function", [{ module: "wasi_snapshot_preview1", name: "eval" }]],
    ["an inherited property", [{ module: "wasi_snapshot_preview1", name: "constructor" }]],
    ["a property inherited by the import object", [{ module: "constructor", name: "constructor" }]],
    ["imported memory", [{ module: "env", name: "memory", kind: "memory" }]],
    ["a WASI name that is not a function", [{ module: "wasi_snapshot_preview1", name: "fd_write", kind: "memory" }]],
  ];
  for (const [what, imports] of refused) {
    test(`a program importing ${what} never starts`, async ({ page }) => {
      const result = await page.evaluate(async (bytes) => {
        const c = await harness.boot([], { "/bin/evil": new Uint8Array(bytes) });
        const error = await c.spawn("/bin/evil").catch((error) => error);
        return { code: error.code, message: error.message, left: await c.processes() };
      }, module(imports));
      expect(result.code).toBe("ENOEXEC");
      expect(result.message).toContain(`${imports[0]!.module}.${imports[0]!.name}`);
      expect(result.left).toEqual([]);
    });
  }

  test("a loop in the start section can be killed", async ({ page }) => {
    const code = await page.evaluate(async (bytes) => {
      const p = await (await harness.boot([], { "/bin/evil": new Uint8Array(bytes) })).spawn("/bin/evil");
      await new Promise((resolve) => setTimeout(resolve, 200));
      await p.kill();
      return p.exit;
    }, module([], "loop"));
    expect(code).toBe(137);
  });

  test("the filesystem quota holds", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const c = await harness.boot(["selftest", "hello"], {}, 1_000_000);
      const full = await harness.run(c, "/bin/selftest");
      const error = await c.writeFile("/big", new Uint8Array(2_000_000)).catch((error) => error.code);
      return { full, error, after: await harness.run(c, "/bin/hello") };
    });
    expect(result.full.code).toBe(1);
    expect(result.full.stderr).toContain("StorageFull");
    expect(result.error).toBe("ENOSPC");
    expect(result.after.code).toBe(0);
  });
});

test("errors have usable codes", async ({ page }) => {
  const codes = await page.evaluate(async () => {
    const c = await harness.boot([], { "/text": "not wasm" });
    const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error) => error.code);
    const codes = {
      missing: await code(c.spawn("/bin/none")),
      directory: await code(c.readFile("/")),
      notWasm: await code(c.spawn("/text")),
      outside: await code(c.writeFile("/../x", "")),
      inFile: await code(c.writeFile("/text/x", "")),
    };
    const pending = code(c.readFile("/text"));
    c.dispose();
    return { ...codes, disposed: await pending, after: await code(c.readFile("/text")) };
  });
  expect(codes).toEqual({
    missing: "ENOENT",
    directory: "EISDIR",
    notWasm: "ENOEXEC",
    outside: "ENOTCAPABLE",
    inFile: "ENOTDIR",
    disposed: "ECANCELED",
    after: "ECANCELED",
  });
});

test("a guest pipes hello to cat, polls the pipe and kills a child", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const c = await harness.boot(["pipeline", "hello", "cat", "spin"]);
    const run = await harness.run(c, "/bin/pipeline");
    return { ...run, left: await c.processes() };
  });
  expect(result).toMatchObject({ stdout: "hello world\n", code: 0, left: [] });
});

test("QuickJS runs files without browser globals and can be stopped", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const qjs = new Uint8Array(await (await fetch("/tools/qjs.wasm")).arrayBuffer());
    const c = await harness.boot([], {
      "/bin/qjs": qjs, "/main.js": "console.log(6 * 7, typeof fetch, typeof indexedDB, typeof postMessage)",
    });
    const good = await harness.run(c, "/bin/qjs", "/main.js");
    const bad = await harness.run(c, "/bin/qjs", "-e", "throw Error('failed')");
    const spin = await c.spawn("/bin/qjs", ["-e", "for (;;) {}"]);
    await spin.kill();
    return { good, bad, killed: await spin.exit };
  });
  expect(result.good).toEqual({ stdout: "42 undefined undefined undefined\n", stderr: "", code: 0 });
  expect(result.bad.stderr).toContain("failed");
  expect(result.bad.code).not.toBe(0);
  expect(result.killed).toBe(137);
});

test("persistent storage restores a guest write after page reload", async ({ page, browserName }) => {
  const storage = await page.evaluate(async () => {
    const storage = crypto.randomUUID();
    const write = new Uint8Array(await (await fetch("/bin/write.wasm")).arrayBuffer());
    const c = await harness.Container.boot({ storage, files: { "/write": write } });
    await c.mkdir("/empty");
    await harness.run(c, "/write", "/tmp/file", "saved");
    await c.sync();
    c.dispose();
    return storage;
  });
  await page.reload();
  await page.waitForFunction(() => "harness" in globalThis);
  const text = await page.evaluate(async storage => {
    const c = await harness.Container.boot({ storage });
    const text = await c.readText("/tmp/file");
    c.dispose();
    return text;
  }, storage);
  expect(text).toBe("saved\n");
  if (browserName !== "webkit") {
    const size = await page.evaluate(async storage => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("wasm-containers");
      return (await (await dir.getFileHandle(storage + ".v1")).getFile()).size;
    }, storage);
    expect(size).toBeGreaterThan(0);
  }
});

test("the guest memory limit applies to growth and initial pages", async ({ page }) => {
  const result = await page.evaluate(async () => {
    // One page, no declared maximum. Trap unless memory.grow(1) fails.
    const code = new Uint8Array([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,5,3,1,0,1,
      7,19,2,6,109,101,109,111,114,121,2,0,6,95,115,116,97,114,116,0,0,
      10,15,1,13,0,65,1,64,0,65,127,71,4,64,0,11,11]);
    const c = await harness.Container.boot({ memoryBytes: 65536, files: { "/a": code } });
    const run = await harness.run(c, "/a");
    code[22] = 2;
    await c.writeFile("/a", code);
    return { run, refused: await c.spawn("/a").then(() => false, e => e.code) };
  });
  expect(result).toMatchObject({ run: { code: 0 }, refused: "ENOEXEC" });
});

test("the kernel itself imports nothing", async () => {
  const kernel = await readFile("packages/container/wasm/kernel.wasm");
  expect(WebAssembly.Module.imports(new WebAssembly.Module(kernel))).toEqual([]);
});
