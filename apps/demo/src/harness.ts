/** Exposes the SDK to `tests/container.spec.ts`, which drives it from outside the page. */
import { Container } from "@wasm-containers/container";

async function boot(programs: string[], files: Record<string, string | Uint8Array> = {}, fsBytes?: number) {
  const loaded = await Promise.all(
    programs.map(async (name) => [`/bin/${name}`, new Uint8Array(await (await fetch(`/bin/${name}.wasm`)).arrayBuffer())] as const),
  );
  return Container.boot({ files: { ...Object.fromEntries(loaded), ...files }, ...(fsBytes && { fsBytes }) });
}

async function run(container: Container, path: string, ...args: string[]) {
  const process = await container.spawn(path, args);
  const [stdout, stderr, code] = await Promise.all([process.stdout.text(), process.stderr.text(), process.exit]);
  return { stdout, stderr, code };
}

const harness = { Container, boot, run };
declare global {
  var harness: { Container: typeof Container; boot: typeof boot; run: typeof run };
}
globalThis.harness = harness;
