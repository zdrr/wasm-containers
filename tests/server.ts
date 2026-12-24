import { preview } from "vite";
import { resolve } from "node:path";

// Own the preview server in this process so Windows never leaves an npm child listening.
export default async function setup() {
  const root = resolve("apps/demo");
  const server = await preview({ root, configFile: resolve(root, "vite.config.ts"), preview: { port: 4174 } });
  return () => server.close();
}
