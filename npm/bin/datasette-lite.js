#!/usr/bin/env node
// The datasette-lite command. Run "datasette-lite help" for usage.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));

const USAGE = `datasette-lite - Datasette, Python included, from npm

  datasette-lite build [options]      Build a static directory that works offline.
  datasette-lite copy-assets <dir>    Copy the browser files (JavaScript, service
                                      worker, Pyodide, wheels) into your site.
  datasette-lite info                 Show what is in the bundle.

Options for build:
  --output DIR          Output directory (default ./dist)
  --install PLUGIN      Bundle a requirement or a local .whl file (repeatable)
  --playground          Enable arbitrary PyPI plugins and wheel URLs at runtime.
                        Use a separate origin without private data.
  --datasette VERSION   Pin a release or provide a reviewed local .whl file
  --update              Resolve afresh instead of using the bundled default lock
  --stable              Prefer stable packages
  --lock FILE           Replay a previous datasette-lite.lock.json
  --lightweight         Emit only a host page using this exact release on UNPKG
  --refresh             Update only JS, Python and host files in a previous build
`;

async function copyAssets(target) {
  if (!target) throw new Error("Usage: datasette-lite copy-assets <dir>");
  await fs.cp(DIST, target, {
    recursive: true,
    // Omit the sample page and its data.
    filter: (source) => !["index.html", "demo.db", "demo"].includes(path.relative(DIST, source)),
  });
  console.error(`Copied to ${target} - load ${path.join(target, "datasette-lite.js")} as a module script`);
}

async function info() {
  const manifest = JSON.parse(await fs.readFile(path.join(DIST, "manifest.json"), "utf8"));
  console.log(`Datasette ${manifest.datasette}, Python ${manifest.python}, Pyodide ${manifest.pyodide}`);
  for (const [name, version] of Object.entries(manifest.packages)) {
    console.log(`  ${name} ${version}`);
  }
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command == "build" && rest.includes("--help")) console.log(USAGE);
  else if (command == "build") {
    process.argv.splice(2, 1);
    await import("../build/build.mjs");
  } else if (command == "copy-assets") await copyAssets(rest[0]);
  else if (command == "info") await info();
  else {
    console.log(USAGE);
    process.exitCode = command && command != "help" && command != "--help" ? 1 : 0;
  }
} catch (error) {
  console.error("Error: " + ((error && error.message) || error));
  process.exitCode = 1;
}
