#!/usr/bin/env node
// By default only the builder chooses code and resolves wheels. The opt-in
// Playground build includes a separate runtime installer.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { addLocalPlugin, loadWheel, resolve, sha256, verify } from "./resolve.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
// Reuse the bundled interpreter when run via npx. Only a source checkout
// needs the pyodide npm dependency. The full upstream package list is used
// only by the builder; the browser receives an empty package index.
// npm excludes package-lock.json from tarballs.
const checkout = existsSync(path.join(ROOT, "package-lock.json"));
const PYODIDE = checkout ? path.dirname(createRequire(import.meta.url).resolve("pyodide/package.json"))
  : path.join(ROOT, "dist/pyodide");
const upstreamFile = checkout ? path.join(PYODIDE, "pyodide-lock.json") : path.join(ROOT, "build/pyodide-upstream.json");
const { loadPyodide, version: pyodideVersion } = await import(pathToFileURL(path.join(PYODIDE, "pyodide.mjs")));
const readJSON = async (filename) => JSON.parse(await fs.readFile(filename, "utf8"));
const writeJSON = (filename, data) => fs.writeFile(filename, JSON.stringify(data, null, 2) + "\n");
const npm = await readJSON(path.join(ROOT, "package.json"));
const LOCK = "datasette-lite.lock.json";
const ARCHIVE = "site-packages.tar.xz";
const CACHE = path.resolve(process.env.DATASETTE_LITE_CACHE || ".cache", "pyodide-" + pyodideVersion);
const options = parseArgs({ options: {
  install: { type: "string", multiple: true, default: [] },
  playground: { type: "boolean", default: false },
  datasette: { type: "string" },
  stable: { type: "boolean" },
  output: { type: "string" },
  out: { type: "string" },
  lock: { type: "string" },
  update: { type: "boolean" },
  refresh: { type: "boolean" },
  lightweight: { type: "boolean" },
} }).values;
const output = path.resolve(options.output || options.out || "dist");

async function writeLightweight(existing) {
  if (options.refresh || options.playground || options.install.length || options.lock || options.update || options.stable || options.datasette) {
    throw new Error("--lightweight uses the published package. Use only --output with this option.");
  }
  const target = path.join(output, "index.html");
  const marker = "<!-- datasette-lite build --lightweight -->";
  if (existing.length && (existing.length !== 1 || existing[0] !== "index.html" ||
      !(await fs.readFile(target, "utf8")).includes(marker))) {
    throw new Error("Use a separate empty output directory for --lightweight");
  }
  const moduleURL = `https://unpkg.com/${npm.name}@${npm.version}/dist/datasette-lite.js`;
  const template = await fs.readFile(new URL("./lightweight.html", import.meta.url), "utf8");
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(target, template.replace("__MODULE_URL__", moduleURL));
  console.log(`Wrote ${target}. Requires a published ${npm.name}@${npm.version} on UNPKG and network access.`);
}

// Share the Python ASGI bridge with the hosted site, as tests/test_bridge.py
// does. The installed CLI can reuse the copy bundled in its own dist/.
async function pythonSources() {
  if (!checkout) {
    const { BRIDGE_PY, HANDLE_PY, RUNTIME_PY } = await import("../dist/python.js");
    return { BRIDGE_PY, HANDLE_PY, RUNTIME_PY };
  }
  const worker = await fs.readFile(path.join(ROOT, "../webworker.js"), "utf8");
  function block(name) {
    const start = "const " + name + " = String.raw`";
    const begin = worker.indexOf(start);
    const end = worker.indexOf("`;", begin + start.length);
    if (begin === -1 || end === -1) throw new Error("Missing " + name + " in webworker.js");
    return worker.slice(begin + start.length, end);
  }
  const source = (file) => fs.readFile(path.join(ROOT, "src", file), "utf8");
  return {
    BRIDGE_PY: block("BRIDGE_PY"),
    HANDLE_PY: block("HANDLE_PY"),
    RUNTIME_PY: await source("imports.py") + "\n" + await source("runtime.py"),
  };
}

// Only the demo uses the inspector. Keep it available offline without
// requiring esbuild or node_modules in sites built by the installed CLI.
async function writeDemo(dist) {
  const outdir = path.join(dist, "demo");
  if (!checkout) return fs.cp(path.join(ROOT, "dist/demo"), outdir, { recursive: true });
  const { build } = await import("esbuild");
  const require = createRequire(import.meta.url);
  const entry = require.resolve("@observablehq/inspector");
  const inspector = path.dirname(entry);
  const isoformat = path.dirname(createRequire(entry).resolve("isoformat"));
  await build({
    entryPoints: {
      repl: path.join(ROOT, "src/repl.js"),
      embed: path.join(ROOT, "src/embed.js"),
      inspector: path.join(inspector, "style.css"),
    },
    // The repository's private prototype version isn't published on UNPKG.
    define: { __UNPKG_VERSION__: JSON.stringify(npm.private ? "0.1.0-alpha.2" : npm.version) },
    bundle: true, format: "esm", outdir,
  });
  for (const [name, dir] of Object.entries({ inspector, isoformat })) {
    await fs.copyFile(path.join(dir, "../LICENSE"), path.join(outdir, name + "-LICENSE"));
  }
}

async function writeApp(dist, manifest) {
  await writeDemo(dist);
  if (manifest.playground) {
    const { writeOnlineInstaller } = await import("./online.mjs");
    await writeOnlineInstaller(dist);
  }
  const python = { ...await pythonSources(), MANIFEST: manifest };
  await fs.writeFile(path.join(dist, "python.js"), "// Generated by datasette-lite build\n" +
    Object.entries(python).map(([key, value]) => `export const ${key} = ${JSON.stringify(value)};\n`).join("") +
    (manifest.playground ? 'export { installOnline } from "./online.js";\n' : "export const installOnline = null;\n"));
  const browser = ["core.js", "plugins.js", "worker.js", "transport.js", "element.js", "sw-bridge.js",
    "datasette-lite.js", "frame.html", "datasette-lite.d.ts", "index.html"];
  for (const name of browser) {
    const file = checkout && name === "index.html" ? "demo.html" : name;
    const source = await fs.readFile(path.join(ROOT, checkout ? "src" : "dist", file), "utf8");
    await fs.writeFile(path.join(dist, name), source.replace('"__VERSION__"', JSON.stringify(npm.version)));
  }
  for (const name of ["LICENSE", "sw.js"]) {
    await fs.copyFile(path.join(ROOT, checkout ? ".." : "dist", name), path.join(dist, name));
  }
}

async function dependencies(resolver, upstream) {
  const sqlite = resolver.runPython("__import__('sqlite3').sqlite_version");
  const env = { format: 1, pyodide: pyodideVersion, python: upstream.info.python, sqlite };
  if (!options.lock) {
    return { ...env, runtime: {}, ...await resolve(resolver, upstream, options) };
  }
  const lock = await readJSON(options.lock);
  for (const [key, value] of Object.entries(env)) {
    if (lock[key] !== value) throw new Error(`Incompatible lock: expected ${key} ${value}`);
  }
  for (const spec of options.install) await addLocalPlugin(lock, spec);
  return lock;
}

async function assemble(dist) {
  const pyDir = path.join(dist, "pyodide");
  await fs.mkdir(pyDir);
  await fs.mkdir(CACHE, { recursive: true });
  const lockFileContents = await fs.readFile(upstreamFile, "utf8");
  const resolver = await loadPyodide({ lockFileContents, packageCacheDir: CACHE, stdout() {}, stderr: console.error });
  const upstream = JSON.parse(lockFileContents);
  const lock = await dependencies(resolver, upstream);
  const entries = Object.entries(lock.packages);
  if (!lock.packages.datasette || lock.packages.micropip) throw new Error("Invalid fixed package set");
  for (const plugin of lock.plugins) {
    if (!Object.hasOwn(lock.packages, plugin)) throw new Error("Missing locked plugin " + plugin);
  }
  for (const name of ["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip"]) {
    const bytes = await fs.readFile(path.join(PYODIDE, name));
    if (options.lock) verify(bytes, lock.runtime[name], name);
    lock.runtime[name] = sha256(bytes);
    await fs.writeFile(path.join(pyDir, name), bytes);
  }
  // Fixed builds have no package index or runtime installer. Only their
  // explicitly locked optional wheels can be added to the base archive.
  const optionalPlugins = {};
  if (options.playground) {
    const { writeOnlineIndex } = await import("./online.mjs");
    await writeOnlineIndex(dist, upstream, CACHE, pyodideVersion);
  } else {
    await writeJSON(path.join(pyDir, "pyodide-lock.json"), { info: upstream.info, packages: {} });
    for (const [name, wheels] of Object.entries(lock.optionalPlugins || {})) {
      if (Object.hasOwn(lock.packages, name)) continue;
      for (const wheel of wheels) {
        const bytes = await loadWheel(wheel, CACHE);
        await fs.writeFile(path.join(pyDir, wheel.file), bytes);
      }
      optionalPlugins[name] = wheels;
    }
  }
  await Promise.all(entries.map(async ([, wheel]) => {
    const bytes = await loadWheel(wheel, CACHE);
    delete wheel.path;
    await fs.writeFile(path.join(pyDir, wheel.file), bytes);
  }));
  await writeJSON(path.join(dist, LOCK), lock);
  resolver.FS.mkdirTree("/bundle");
  resolver.FS.mount(resolver.FS.filesystems.NODEFS, { root: pyDir }, "/bundle");
  if (optionalPlugins["datasette-maplibre"]) {
    // Reuse the public domain land outlines in the locked Charts wheel.
    // MapLibre can then draw its basemap without contacting a tile server.
    const charts = lock.optionalPlugins["datasette-charts"]?.[0];
    if (!charts) throw new Error("The offline MapLibre basemap needs a locked Charts wheel");
    resolver.FS.writeFile("/charts.whl", await loadWheel(charts, CACHE));
    resolver.globals.set("charts_wheel", "/charts.whl");
    resolver.runPython(await fs.readFile(new URL("./land.py", import.meta.url), "utf8"));
  }
  resolver.globals.set("archive_json", JSON.stringify({
    out: "/bundle/" + ARCHIVE,
    wheels: entries.map(([, wheel]) => ({ path: "/bundle/" + wheel.file, dynlib: !!wheel.dynlib })),
  }));
  const archive = JSON.parse(await resolver.runPythonAsync(
    await fs.readFile(new URL("./archive.py", import.meta.url), "utf8"),
  ));
  for (const [, wheel] of entries) await fs.rm(path.join(pyDir, wheel.file));
  await fs.chmod(path.join(pyDir, ARCHIVE), 0o644);
  const bytes = await fs.readFile(path.join(pyDir, ARCHIVE));
  const manifest = {
    datasette: lock.packages.datasette.version,
    pyodide: lock.pyodide, python: lock.python, sqlite: lock.sqlite,
    plugins: lock.plugins,
    optionalPlugins, playground: options.playground,
    archive: { file: ARCHIVE, size: bytes.length, sha256: sha256(bytes), dynlibs: archive.dynlibs },
    packages: Object.fromEntries(entries.map(([name, wheel]) => [name, wheel.version])),
  };
  await writeJSON(path.join(dist, "manifest.json"), manifest);
  await writeApp(dist, manifest);

  // Create the example database with the same SQLite used in the browser.
  resolver.globals.set("demo_sql", await fs.readFile(path.join(ROOT, "src/demo.sql"), "utf8"));
  resolver.runPython(`
import sqlite3
demo = sqlite3.connect("/demo.db")
demo.executescript(demo_sql)
demo.close()
`);
  await fs.writeFile(path.join(dist, "demo.db"), resolver.FS.readFile("/demo.db"));

  // Test the generated artifact in a fresh process with fetch disabled.
  await writeJSON(path.join(dist, "package.json"), { type: "module", private: true });
  const test = spawnSync(process.execPath, [path.join(ROOT, "build/selftest.mjs"), manifest.datasette, dist], {
    stdio: "inherit",
  });
  if (test.status !== 0) throw new Error("The offline self-test failed");
  return manifest;
}

async function report(manifest) {
  let raw = 0, compressed = 0;
  for (const file of await fs.readdir(output, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const bytes = await fs.readFile(path.join(file.parentPath || file.path, file.name));
    raw += bytes.length;
    compressed += gzipSync(bytes).length;
  }
  const mb = (size) => (size / 1024 / 1024).toFixed(1);
  console.log(`Datasette ${manifest.datasette}, Python ${manifest.python}, SQLite ${manifest.sqlite}, Pyodide ${manifest.pyodide}`);
  console.log(`${Object.keys(manifest.packages).length} packages in ${ARCHIVE}. See manifest.json and ${LOCK}`);
  if (manifest.plugins.length) {
    console.log("Bundled plugins: " + manifest.plugins.join(", "));
    console.log("Review each plugin's external asset and service requirements before advertising offline support.");
  }
  if (manifest.playground) console.warn("Playground build: install can execute third-party plugins. Use a separate origin without private data.");
  console.log(`${output}/ is ${mb(raw)} MiB (${mb(compressed)} MiB gzipped). Offline self-test passed.`);
}

async function main() {
  if (options.lock && (options.datasette || options.stable || options.update)) {
    throw new Error("Cannot override a locked build with --datasette, --stable or --update");
  }
  if (options.stable && options.datasette) throw new Error("Use either --stable or --datasette");
  const existing = await fs.readdir(output).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  if (options.lightweight) return writeLightweight(existing);
  if (existing.length && (!existing.includes("manifest.json") || !existing.includes("python.js"))) {
    throw new Error("Choose an empty output directory or a previous Datasette Lite build");
  }
  if (existing.length) {
    const previous = await readJSON(path.join(output, "manifest.json"));
    if (options.playground !== !!previous.playground) {
      throw new Error("Use separate output directories for fixed and --playground builds");
    }
    if (options.refresh) {
      if (options.install.length || options.datasette || options.stable || options.lock || options.update) {
        throw new Error("--refresh only updates application files in an existing build");
      }
      await writeApp(output, previous);
      console.log("Refreshed application code in " + output);
      return;
    }
  } else if (options.refresh) throw new Error("--refresh needs an existing output directory");
  if (!options.lock && !options.datasette && !options.stable && !options.install.length && !options.update) {
    options.lock = path.join(ROOT, "build/default.lock.json");
  }
  // Never remove a publisher's own files. Only copy generated files over
  // after the build (including the offline self-test) has succeeded.
  await fs.mkdir(path.dirname(output), { recursive: true });
  const stage = await fs.mkdtemp(path.join(path.dirname(output), ".datasette-lite-build-"));
  try {
    const manifest = await assemble(stage);
    await fs.mkdir(output, { recursive: true });
    await fs.cp(stage, output, { recursive: true });
    await report(manifest);
  } finally {
    await fs.rm(stage, { force: true, recursive: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message || error);
  process.exitCode = 1;
}
