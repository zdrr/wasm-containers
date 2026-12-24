import type { Container } from "@wasm-containers/container";

export const rustEnv = {
  HOME: "/", PATH: "/bin", PWD: "/", TMPDIR: "/tmp", RUSTC: "/bin/rustc",
  RUSTC_SYSROOT: "/", RUST_MIN_STACK: "16777216", CARGO: "/bin/cargo", CARGO_HOME: "/cargo",
  CARGO_BUILD_TARGET: "wasm32-wasip1", CARGO_BUILD_JOBS: "1", CARGO_INCREMENTAL: "0",
  CARGO_PROFILE_DEV_DEBUG: "0",
};

async function asset(url: string) {
  const response = await fetch(url);
  if (!response.ok || response.headers.get("content-type")?.includes("text/html"))
    throw Error("Missing " + url + ". Rebuild the demo.");
  return response;
}

export async function installRust(container: Container) {
  const paths: string[] = await (await asset("/tools/rust.json")).json();
  await container.mkdir("/tmp");
  for (const path of paths) {
    const bytes = new Uint8Array(await (await asset("/tools/" + path)).arrayBuffer());
    await container.writeFile(path === "bin/cargo.wasm" ? "/bin/cargo" : "/" + path, bytes);
  }
  const driver = await asset("/bin/rustc-driver.wasm");
  await container.writeFile("/bin/rustc", new Uint8Array(await driver.arrayBuffer()));
}

export async function installProject(container: Container) {
  const files: Record<string, string> = await (await asset("/tools/project.json")).json();
  for (const [path, data] of Object.entries(files))
    await container.writeFile(path, Uint8Array.from(atob(data), c => c.charCodeAt(0)));
}

// Reserve shared pages up front to avoid cross-Worker growth during large LLVM jobs.
export const rustLimits = {
  memoryBytes: 1024 ** 3,
  sharedInitialBytes: 512 * 1024 ** 2,
  fsBytes: 512 * 1024 ** 2,
};
