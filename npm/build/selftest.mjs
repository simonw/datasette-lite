// Run by build.mjs once dist/ is written: start Datasette from dist/ with
// fetch() disabled, load the demo database and make real requests.
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [expectedVersion, dist] = process.argv.slice(2);

globalThis.fetch = (url) => {
  throw new Error(`The bundle tried to fetch ${url} - it is not self-contained`);
};

const { boot } = await import(pathToFileURL(path.join(dist, "core.js")));
const indexURL = path.join(dist, "pyodide") + path.sep;
const { loadPyodide } = await import(pathToFileURL(path.join(indexURL, "pyodide.mjs")));
const runtime = await boot(
  { loadPyodide, indexURL, readUrl: (url) => fs.readFile(url) },
  { databases: [{ name: "demo", data: await fs.readFile(path.join(dist, "demo.db")) }] },
);
async function request(url) {
  const { status, body } = await runtime.request({ url });
  return new Response(body, { status });
}
const sql = encodeURIComponent("select count(*) as n from plants");
const route = expectedVersion.startsWith("0.") ? "/demo.json" : "/demo/-/query.json";
const rows = await (await request(route + "?_shape=array&sql=" + sql)).json();
if (!(rows[0].n > 0)) {
  throw new Error(`Self-test: unexpected query result ${JSON.stringify(rows)}`);
}
const versions = await (await request("/-/versions.json")).json();
if (versions.datasette.version != expectedVersion) {
  throw new Error(`Self-test: Datasette ${versions.datasette.version}, expected ${expectedVersion}`);
}
const page = await request("/demo/plants");
const html = await page.text();
if (page.status != 200 || !html.includes("Meyer lemon")) {
  throw new Error("Self-test: the table page did not render");
}
if (runtime.manifest.plugins.length) {
  const response = await request("/-/plugins.json");
  if (!response.ok) throw new Error("Self-test: could not read the Datasette plugin list");
  const plugins = await response.json();
  const canonical = (name) => name.toLowerCase().replace(/[-_.]+/g, "-");
  for (const name of runtime.manifest.plugins) {
    if (!plugins.some((plugin) => canonical(plugin.name) === name)) {
      throw new Error(`Self-test: ${name} was installed but Datasette did not register it as a plugin`);
    }
  }
}
// Check the resources declared on a real page. A plugin may also initiate
// requests at runtime, which the browser tests exercise separately.
const sources = new Set();
for (const [tag] of html.matchAll(/<(?:script|link|img)\b[^>]*>/gi)) {
  if (/^<link/i.test(tag) && !/rel=["']stylesheet["']/i.test(tag)) continue;
  const src = /\s(?:src|href)=["']([^"']+)["']/i.exec(tag)?.[1];
  if (!src || src.startsWith("data:")) continue;
  const url = new URL(src, "http://localhost/demo/plants");
  if (url.origin !== "http://localhost") throw new Error("Self-test: external asset " + src);
  sources.add(url.pathname + url.search);
}
for (const src of sources) {
  const result = await request(src);
  if (!result.ok) throw new Error(`Self-test: missing bundled resource ${src} (HTTP ${result.status})`);
}
