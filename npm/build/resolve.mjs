// Resolve dependencies here, never in the browser. The output of this module
// is a lock file, including source URLs and hashes for the *actual* WASM
// platform that will run Datasette. A replay does not need micropip or PyPI's
// package index.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (name) => name.toLowerCase().replace(/[-_.]+/g, "-");
const isWheel = (spec) => spec.endsWith(".whl");
const filePath = (spec) => spec.startsWith("file:") ? fileURLToPath(spec) : spec;
const packageName = (spec) => canonical(isWheel(spec)
  ? path.basename(spec).split("-")[0]
  : spec.split(/[=<>!~ \[;@]/)[0]);

export function verify(bytes, expected, label) {
  if (sha256(bytes) !== expected) throw new Error(`${label}: SHA-256 mismatch`);
}

export async function loadWheel(wheel, cache) {
  const { file, url, sha256: expected } = wheel;
  if (!file.endsWith(".whl") || path.basename(file) !== file) throw new Error("Invalid wheel name: " + file);
  // Keep absolute paths to local files out of the distributable lock file.
  const cached = path.join(cache, file);
  let bytes;
  if (!url && wheel.path) {
    bytes = await fs.readFile(wheel.path);
  } else {
    bytes = await fs.readFile(cached).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  const shouldCache = !bytes || wheel.path;
  if (!bytes) {
    if (!url) throw new Error(`Supply the locked local wheel ${file} in ${cache}`);
    if (!url.startsWith("https://")) throw new Error("Expected an HTTPS wheel URL");
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  verify(bytes, expected, file);
  // A developer can build several targets concurrently from the same cache.
  if (shouldCache) {
    const temp = cached + "." + randomUUID();
    await fs.writeFile(temp, bytes);
    await fs.rename(temp, cached);
  }
  return bytes;
}

// For offline development a previously locked build can be extended with an
// explicit plugin wheel if its dependencies are already in the lock.
export async function addLocalPlugin(lock, spec) {
  const name = packageName(spec);
  if (!isWheel(spec) || /^https?:/.test(spec)) {
    throw new Error("Rebuild without --lock to resolve new packages. Only local .whl plugins can extend a lock.");
  }
  const file = path.basename(spec);
  const version = file.split("-")[1];
  if (lock.packages[name]) throw new Error(`${name} is already in the lock`);
  const bytes = await fs.readFile(filePath(spec));
  lock.plugins.push(name);
  lock.packages[name] = { file, version, sha256: sha256(bytes), path: filePath(spec) };
}

export async function resolve(pyodide, upstream, options) {
  const requirements = [
    "idna>=3.18", "python-multipart==0.0.15", "typing-extensions>=4.12.2",
    !options.datasette ? "datasette" : isWheel(options.datasette)
      ? options.datasette : `datasette==${options.datasette}`,
    "sqlite-utils", ...options.install,
  ];
  console.log(`Pyodide ${pyodide.version}: resolving ${requirements.join(", ")}`);
  await pyodide.loadPackage(["micropip", "packaging", "setuptools"], { messageCallback() {} });

  // Install reviewed local wheels into the resolver's virtual filesystem.
  // This also resolves their declared dependencies for the target platform.
  const local = new Map();
  for (const [i, spec] of requirements.entries()) {
    if (isWheel(spec) && !spec.startsWith("https://")) {
      const url = "emfs:/" + path.basename(spec);
      local.set(url, filePath(spec));
      pyodide.FS.writeFile(url.substring(5), await fs.readFile(filePath(spec)));
      requirements[i] = url;
    }
  }
  pyodide.globals.set("requirements_json", JSON.stringify(requirements));
  pyodide.globals.set("pre", !options.stable);
  const { installed, repaired } = JSON.parse(
    await pyodide.runPythonAsync(await fs.readFile(new URL("./resolve.py", import.meta.url), "utf8")),
  );
  if (repaired.length) console.log("Added missing dependencies: " + repaired.join(", "));

  const distributions = new Map(installed.map((item) => [canonical(item.name), item]));
  const wheels = new Map(installed.filter((item) => item.url).map((item) => [canonical(item.name), item]));
  const loaded = new Set(Object.keys(pyodide.loadedPackages).map(canonical));
  const available = new Map(Object.values(upstream.packages).map((item) => [canonical(item.name), item]));
  // Exclude the resolver and Python tools needed only by server-side commands.
  const excluded = new Set(["micropip", "pip", "uvicorn", "hupper"]);
  const plugins = [...new Set(options.install.map(packageName))];
  const packages = {};
  function include(name) {
    name = canonical(name);
    if (excluded.has(name) || Object.hasOwn(packages, name)) return;
    const dist = distributions.get(name);
    const builtin = available.get(name);
    // importlib.metadata may see two installations of a package if a PyPI
    // release replaced a Pyodide version. Prefer the wheel from PyPI.
    const wheel = wheels.get(name);
    if (wheel) {
      const file = decodeURIComponent(new URL(wheel.url).pathname.split("/").pop());
      const source = local.has(wheel.url) ? { path: local.get(wheel.url) } : { url: wheel.url };
      packages[name] = { version: wheel.version, file, sha256: wheel.sha256, ...source };
      wheel.requires.forEach(include);
    } else if (builtin && loaded.has(name)) {
      const url = `https://cdn.jsdelivr.net/pyodide/v${pyodide.version}/full/${builtin.file_name}`;
      packages[name] = { version: builtin.version, file: builtin.file_name, sha256: builtin.sha256, url };
      if (builtin.install_dir === "dynlib") packages[name].dynlib = true;
      builtin.depends.forEach(include);
      dist?.requires.forEach(include);
    } else {
      throw new Error(`Missing required wheel for ${name}`);
    }
  }
  ["datasette", "sqlite-utils", "python-multipart", "idna", "typing-extensions", "setuptools", ...plugins].forEach(include);
  for (const plugin of plugins) {
    if (!Object.hasOwn(packages, plugin)) throw new Error("Cannot bundle " + plugin);
  }
  return { plugins, packages: Object.fromEntries(Object.entries(packages).sort()) };
}
