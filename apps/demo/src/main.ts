/// <reference types="vite/client" />
import cargo from "../../../examples/serde/src/main.rs?raw";
import { installRust, installProject, rustEnv, rustLimits } from "./jobs.ts";
import { Container, ContainerError, type Process } from "@wasm-containers/container";

const PROGRAMS = ["hello", "cat", "write", "ls", "spin", "crash", "fill", "selftest", "escape", "bench", "pipeline", "qjs"];
const EXAMPLES: [label: string, command: string][] = [
  ["Hello world", "hello /etc/name"],
  ["Pipe between guests", "pipeline"],
  ["List files", "ls /bin"],
  ["Write a file", "write /tmp/note written by one process"],
  ["Read it back", "cat /tmp/note"],
  ["Talk to stdin", "cat"],
  ["Infinite loop", "spin"],
  ["Panic", "crash"],
  ["Filesystem self-test", "selftest"],
  ["Try to escape", "escape"],
  ["Benchmark", "bench"],
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const log = $("log");
const line = $<HTMLInputElement>("line");
const mode = $("mode");
const stop = $<HTMLButtonElement>("stop");
const eof = $<HTMLButtonElement>("eof");
const examples = $("examples");

const language = $<HTMLSelectElement>("language");
const source = $<HTMLTextAreaElement>("source");
const execute = $<HTMLButtonElement>("run");
const samples: Record<string, string> = {
  cargo,
  js: 'console.log("Hello from QuickJS");\nconsole.log(typeof fetch, typeof indexedDB);',
  rust: 'fn main() { println!("Hello from Rust"); }',
  test: '#[test]\nfn addition() { assert_eq!(2 + 2, 4); }',
  lint: 'fn main() { let unused = 42; }',
};
let rustInstalled = false;
let projectInstalled = false;

let running: { process: Process; input: WritableStreamDefaultWriter } | undefined;

function print(text: string, kind = "stdout") {
  const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const span = document.createElement("span");
  span.className = kind;
  span.textContent = text;
  log.append(span);
  if (follow) log.scrollTop = log.scrollHeight;
}

function setRunning(next: typeof running | "starting") {
  running = next === "starting" ? undefined : next;
  line.disabled = next === "starting";
  stop.hidden = eof.hidden = !running;
  mode.textContent = running ? "stdin" : "$";
  for (const button of examples.children) (button as HTMLButtonElement).disabled = next !== undefined;
  execute.disabled = language.disabled = source.disabled = next !== undefined;
  line.focus();
}

async function show(stream: ReadableStream<Uint8Array>, kind: string) {
  const decoder = new TextDecoder();
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) print(decoder.decode(chunk, { stream: true }), kind);
}

async function start(container: Container, path: string, args: string[], rust = false) {
  const process = await container.spawn(path, args, { stdin: "pipe", env: rust ? rustEnv : {} });
  setRunning({ process, input: process.stdin.getWriter() });
  const [code] = await Promise.all([process.exit, show(process.stdout.stream, "stdout"), show(process.stderr.stream, "stderr")]);
  setRunning("starting");
  return code;
}

async function job(c: Container) {
  const kind = language.value;
  const text = source.value;
  print("$ " + language.selectedOptions[0]!.text + "\n", "command");
  if (kind === "js") {
    await c.writeFile("/main.js", text);
    return start(c, "/bin/qjs", ["/main.js"]);
  }
  if (!rustInstalled) {
    print("Loading the Rust toolchain...\n", "note");
    await installRust(c);
    rustInstalled = true;
  }
  if (kind === "cargo") {
    if (!projectInstalled) await installProject(c);
    projectInstalled = true;
    await c.writeFile("/src/main.rs", text);
    return start(c, "/bin/cargo", ["test", "--offline", "--locked"], true);
  }
  await c.writeFile("/hello.rs", text);
  const flags = kind === "test" ? ["--test"] : kind === "lint" ? ["--emit=metadata", "-W", "unused"] : [];
  const output = kind === "lint" ? "/hello.rmeta" : "/hello.wasm";
  const code = await start(c, "/bin/rustc", ["/hello.rs", "--edition=2021", "-o", output, ...flags], true);
  if (code || kind === "lint") return code;
  return start(c, output, []);
}

async function run(container: Container, command?: string) {
  const [name = "", ...args] = command?.trim().split(/\s+/) ?? [];
  if (command !== undefined && !name) return;
  setRunning("starting");
  try {
    if (command) print(`$ ${command}\n`, "command");
    const code = command === undefined ? await job(container)
      : await start(container, name.startsWith("/") ? name : `/bin/${name}`, args, name === "cargo" || name === "rustc");
    if (code !== 0 || !command) print(`exit code ${code}\n`, "note");
  } catch (error) {
    print(`${error instanceof ContainerError ? error.message : error}\n`, "stderr");
  } finally {
    setRunning(undefined);
  }
}

async function fetchProgram(name: string): Promise<[string, Uint8Array]> {
  const response = await fetch(name === "qjs" ? "/tools/qjs.wasm" : `/bin/${name}.wasm`);
  if (!response.ok) throw new Error(`/bin/${name}.wasm: HTTP ${response.status}`);
  return [`/bin/${name}`, new Uint8Array(await response.arrayBuffer())];
}

try {
  const start = performance.now();
  const programs = await Promise.all(PROGRAMS.map(fetchProgram));
  const container = await Container.boot({ ...rustLimits, files: { "/etc/name": "world", ...Object.fromEntries(programs) } });
  $("status").textContent = `Container ready in ${Math.round(performance.now() - start)} ms`;

  examples.append(
    ...EXAMPLES.map(([label, command]) => {
      const button = document.createElement("button");
      button.textContent = label;
      button.title = command;
      button.onclick = () => void run(container, command);
      return button;
    }),
  );
  $("prompt").onsubmit = (event) => {
    event.preventDefault();
    if (line.disabled) return;
    const text = line.value;
    line.value = "";
    if (!running) return void run(container, text);
    print(`${text}\n`, "note");
    running.input.write(`${text}\n`).catch(() => {}); // it may have just exited
  };
  stop.onclick = () => void running?.process.kill();
  eof.onclick = () => void running?.input.close().catch(() => {});
  let current = language.value;
  source.value = samples[current]!;
  language.onchange = () => {
    samples[current] = source.value;
    current = language.value;
    $("hint").textContent = current === "js" ? "" : "First Rust run loads about 222 MiB.";
    source.value = samples[current] ?? "";
  };
  execute.onclick = () => void run(container);
  setRunning(undefined);
} catch (error) {
  $("status").textContent = "Could not start";
  print(`${error instanceof Error ? error.message : error}\n`, "stderr");
}
