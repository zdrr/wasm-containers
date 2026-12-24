import { resolve } from "node:path";
import { defineConfig } from "vite";

// SharedArrayBuffer only exists on cross-origin isolated pages.
const isolation = {
  // Avoid revalidating nested Worker scripts without isolation headers in WebKit.
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

// A second barrier around the container. The dev server needs inline scripts, so it goes without.
const policy = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");

export default defineConfig({
  worker: { format: "es" },
  build: {
    target: "esnext",
    rolldownOptions: { input: ["index.html", "tests.html"].map((page) => resolve(import.meta.dirname, page)) },
  },
  server: { headers: isolation },
  preview: { port: 4173, strictPort: true, headers: { ...isolation, "Content-Security-Policy": policy } },
});
