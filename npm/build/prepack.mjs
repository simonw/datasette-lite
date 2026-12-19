// Ship the upstream resolver's lock alongside the build tools. The rest of
// the installed CLI can reuse the Pyodide runtime already present in dist/.
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";

const dist = new URL("../dist/", import.meta.url);
const manifest = JSON.parse(await fs.readFile(new URL("manifest.json", dist), "utf8").catch(() => {
  throw new Error("Run npm run build before npm pack");
}));
if (manifest.playground || manifest.plugins.length) {
  throw new Error("Run npm run build with the default package set before npm pack");
}
const pyodideDir = path.dirname(createRequire(import.meta.url).resolve("pyodide/package.json"));
await fs.copyFile(path.join(pyodideDir, "pyodide-lock.json"), new URL("./pyodide-upstream.json", import.meta.url));
