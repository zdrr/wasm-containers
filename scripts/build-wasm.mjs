// Builds the kernel and the guest programs and copies them to where the web side expects them.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";

const root = join(import.meta.dirname, "..");
const cargo = process.env.CARGO ?? "cargo";
const target = process.env.CARGO_TARGET_DIR ?? join(root, "target");

function build(pkg, triple, env = {}) {
  execFileSync(cargo, ["build", "--release", "-p", pkg, "--target", triple], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  return join(target, triple, "release");
}

function install(from, to) {
  mkdirSync(join(to, ".."), { recursive: true });
  copyFileSync(from, to);
  console.log(`${(statSync(to).size / 1024).toFixed(0).padStart(6)} KiB  ${to.slice(root.length + 1)}`);
}

const kernel = build("kernel-wasm", "wasm32-unknown-unknown");
install(join(kernel, "kernel_wasm.wasm"), join(root, "packages/container/wasm/kernel.wasm"));

const guests = build("guests", "wasm32-wasip1");
const bin = join(root, "apps/demo/public/bin");
rmSync(bin, { recursive: true, force: true });
for (const source of readdirSync(join(root, "guests/src/bin"))) {
  const file = `${basename(source, ".rs")}.wasm`;
  install(join(guests, file), join(bin, file));
}
