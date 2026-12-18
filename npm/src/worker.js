// worker.js - a module Web Worker that runs Datasette. datasette-lite.js owns
// it and talks to it with {id, method, args} messages, answered by
// {id, result} or {id, error}. {log: line} messages report startup progress.

import { loadPyodide } from "./pyodide/pyodide.mjs";
import { boot } from "./core.js";

import { serveWorker } from "./transport.js";

let runtime;

async function readUrl(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load a Datasette resource: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

serveWorker((options) => {
  runtime = boot(
    {
      loadPyodide,
      indexURL: new URL("./pyodide/", import.meta.url).href,
      readUrl,
      changed: (changed) => self.postMessage({ changed }),
      log: (line) => self.postMessage({ log: line }),
    },
    options,
  );
  return runtime;
}, {
  async add(item) {
    return [await (await runtime).add(item)];
  },
  async readDatabase(name) {
    const bytes = (await runtime).readDatabase(name);
    return [bytes.buffer, [bytes.buffer]];
  },
});
