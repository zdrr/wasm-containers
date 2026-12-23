import { Container, ContainerError, type Process } from "@wasm-containers/container";

const PROGRAMS = ["hello", "cat", "write", "ls", "spin", "crash", "fill", "selftest", "escape", "bench"];
const EXAMPLES: [label: string, command: string][] = [
  ["Hello world", "hello /etc/name"],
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
  line.focus();
}

async function show(stream: ReadableStream<Uint8Array>, kind: string) {
  const decoder = new TextDecoder();
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) print(decoder.decode(chunk, { stream: true }), kind);
}

async function run(container: Container, command: string) {
  const [name = "", ...args] = command.trim().split(/\s+/);
  if (!name) return;
  setRunning("starting");
  print(`$ ${command}\n`, "command");
  try {
    const process = await container.spawn(name.startsWith("/") ? name : `/bin/${name}`, args, { stdin: "pipe" });
    setRunning({ process, input: process.stdin.getWriter() });
    const [code] = await Promise.all([process.exit, show(process.stdout.stream, "stdout"), show(process.stderr.stream, "stderr")]);
    if (code !== 0) print(`exit code ${code}\n`, "note");
  } catch (error) {
    print(`${error instanceof ContainerError ? error.message : error}\n`, "stderr");
  } finally {
    setRunning(undefined);
  }
}

async function fetchProgram(name: string): Promise<[string, Uint8Array]> {
  const response = await fetch(`/bin/${name}.wasm`);
  if (!response.ok) throw new Error(`/bin/${name}.wasm: HTTP ${response.status}`);
  return [`/bin/${name}`, new Uint8Array(await response.arrayBuffer())];
}

try {
  const start = performance.now();
  const programs = await Promise.all(PROGRAMS.map(fetchProgram));
  const container = await Container.boot({ files: { "/etc/name": "world", ...Object.fromEntries(programs) } });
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
  line.disabled = false;
  line.focus();
} catch (error) {
  $("status").textContent = "Could not start";
  print(`${error instanceof Error ? error.message : error}\n`, "stderr");
}
