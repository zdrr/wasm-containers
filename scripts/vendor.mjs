// Materialize a locked project for offline use. Cargo only downloads sources here.
// Compilation, build scripts and proc macros all run in the browser.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = "examples/serde";
const vendor = "target/browser-vendor";
const files = Object.create(null);
const config = execFileSync("cargo", ["vendor", "--locked", "--manifest-path", join(root, "Cargo.toml"), vendor], { encoding: "utf8" });
files["/.cargo/config.toml"] = Buffer.from(config.replace(vendor, "/vendor")).toString("base64");
function add(dir, prefix) {
  for (const file of readdirSync(dir, { recursive: true })) {
    const path = join(dir, file);
    if (statSync(path).isFile()) files[prefix + file.replaceAll("\\", "/")] = readFileSync(path).toString("base64");
  }
}
add(vendor, "/vendor/");
add(join(root, "src"), "/src/");
for (const name of ["Cargo.lock", "Cargo.toml"]) files["/" + name] = readFileSync(join(root, name)).toString("base64");
mkdirSync("apps/demo/public/tools", { recursive: true });
writeFileSync("apps/demo/public/tools/project.json", JSON.stringify(files));
