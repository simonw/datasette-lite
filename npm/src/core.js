// Start Datasette in the browser worker or the builder's offline self-test.
import { BRIDGE_PY, RUNTIME_PY, HANDLE_PY, MANIFEST } from "./python.js";

import { asgiRequests, toBytes } from "./transport.js";
import { resolvePlugins, loadPlugins } from "./plugins.js";

export { MANIFEST };

const ARCHIVE_PATH = "/tmp/datasette-lite-site-packages.tar.xz";
const UNPACK_PY = `
import importlib, os, tarfile
with tarfile.open("${ARCHIVE_PATH}", "r:xz") as archive:
    archive.extractall("/", filter="fully_trusted")
os.remove("${ARCHIVE_PATH}")
importlib.invalidate_caches()
`;

// "https://example.com/data/Trees.csv?x=1" -> "Trees"
function nameFromUrl(url, fallback) {
  // data: contains the rows themselves and blob: has a temporary identifier.
  if (/^(data|blob):/i.test(url)) return fallback;
  const file = String(url || "").split(/[?#]/)[0].split("/").filter(Boolean).pop() || "";
  const name = decodeURIComponent(file).replace(/\.[^.]*$/, "").trim();
  return name || fallback;
}

function uniqueName(name, used) {
  let candidate = name;
  for (let suffix = 2; used.has(candidate); suffix++) {
    candidate = `${name}_${suffix}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * @param {object} env
 * @param {Function} env.loadPyodide  from pyodide/pyodide.mjs
 * @param {string} env.indexURL       where the bundled pyodide/ directory is
 * @param {Function} env.readUrl      async (url) => Uint8Array
 * @param {Function} [env.log]        called with one line per startup step
 * @param {object} options            see README: databases, csv, tsv, json
 */
export async function boot({ loadPyodide, indexURL, readUrl, log = () => {}, changed }, options = {}) {
  const plugins = resolvePlugins(options.install, indexURL);
  const baseUrl = options.baseUrl || "/";
  if (!baseUrl.startsWith("/") || !baseUrl.endsWith("/")) {
    throw new Error('baseUrl must start and end with "/"');
  }

  // Start fetching the data while Python loads
  let inputCount = 0;
  const pendingFiles = [];
  function input(source, describe) {
    const path = `/tmp/datasette-lite-input-${inputCount++}`;
    let bytes;
    if (source.data != null) bytes = Promise.resolve(toBytes(source.data));
    else if (source.text != null) bytes = Promise.resolve(toBytes(source.text));
    else if (source.url) {
      // Source URLs can contain a complete dataset or private query parameters.
      log("Loading data");
      bytes = readUrl(source.url);
    } else throw new Error(`${describe} needs a url, text or data`);
    // Not awaited until Pyodide is ready - don't let a failure go unhandled
    bytes.catch(() => {});
    pendingFiles.push({ path, bytes });
    return path;
  }
  const entry = (source) => (typeof source == "string" ? { url: source } : source);

  const databaseNames = new Set();
  const databases = (options.databases || []).map(entry).map((source) => {
    return {
      name: uniqueName(source.name || nameFromUrl(source.url, "database"), databaseNames),
      path: input(source, "A database"),
    };
  });
  const imports = [];
  for (const type of ["csv", "tsv", "json"]) {
    for (const source of (options[type] || []).map(entry)) {
      imports.push({
        type,
        text_only: !!source.textOnly,
        delimiter: source.delimiter,
        database: source.database || "data",
        table: source.table || nameFromUrl(source.url, "table"),
        path: input(source, `A ${type} source`),
      });
    }
  }
  log(`Loading Python ${MANIFEST.python} (Pyodide ${MANIFEST.pyodide})`);
  const archive = readUrl(indexURL + MANIFEST.archive.file);
  archive.catch(() => {});
  const pyodide = await loadPyodide({ indexURL });
  // The base packages - Datasette and everything it needs - are one archive
  log(`Loading Datasette ${MANIFEST.datasette}`);
  pyodide.FS.writeFile(ARCHIVE_PATH, await archive);
  pyodide.runPython(UNPACK_PY);
  for (const lib of MANIFEST.archive.dynlibs) {
    // What pyodide.loadPackage() does for a wheel that contains .so files
    await pyodide._api.loadDynlib(lib.path, lib.global, []);
  }

  const manifest = await loadPlugins(pyodide, plugins, indexURL, readUrl, log);
  for (const file of pendingFiles) {
    pyodide.FS.writeFile(file.path, await file.bytes);
  }

  await pyodide.runPythonAsync(BRIDGE_PY);
  await pyodide.runPythonAsync(RUNTIME_PY);
  await pyodide.runPythonAsync(HANDLE_PY);
  const settings = {
    base_url: baseUrl,
    stylesheet: options.stylesheet,
    land_url: manifest.optionalPlugins?.["datasette-maplibre"] && manifest.plugins.includes("datasette-maplibre")
      ? indexURL + "land.geojson" : null,
    databases,
    imports,
    memory: !!options.memory || (!databases.length && !imports.length),
  };
  const start = pyodide.globals.get("start");
  await start(JSON.stringify(settings), log);
  start.destroy();
  const add = pyodide.globals.get("add");

  const snapshot = pyodide.globals.get("snapshot");
  const changes = pyodide.globals.get("database_changes");
  function notifyChanges() {
    if (!changed) return;
    for (const change of JSON.parse(changes())) changed(change);
  }
  let added = 0;
  return {
    manifest,
    pyodide,
    baseUrl,

    ...asgiRequests(pyodide, notifyChanges),

    /**
     * Add data to the running Datasette.
     * {type: "database", name, data} or {type: "csv"|"tsv"|"json", data|text, table, database}
     */
    async add(item) {
      const path = `/tmp/datasette-lite-added-${added++}`;
      if (!["database", "csv", "tsv", "json"].includes(item.type)) {
        throw new Error("Unsupported data format: " + item.type);
      }
      const bytes = item.data != null || item.text != null ? toBytes(item.data ?? item.text) : await readUrl(item.url);
      pyodide.FS.writeFile(path, bytes);
      const name = item.name || nameFromUrl(item.url, item.type == "database" ? "database" : "table");
      const request =
        item.type == "database"
          ? { type: "database", name, path }
          : { type: item.type, database: item.database || "data", table: item.table || name,
              text_only: !!item.textOnly, delimiter: item.delimiter, path };
      try {
        const result = JSON.parse(await add(JSON.stringify(request)));
        notifyChanges();
        return result;
      } finally {
        if (pyodide.FS.analyzePath(path).exists) pyodide.FS.unlink(path);
      }
    },

    /** The bytes of a database as it is now, including any changes made to it */
    readDatabase(name) {
      const path = snapshot(name);
      try {
        return pyodide.FS.readFile(path);
      } finally {
        pyodide.FS.unlink(path);
      }
    },
  };
}
