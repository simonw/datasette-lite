// Exercise the published-file boundary. An in-repository build can accidentally
// depend on ../sw.js, dev dependencies, or Python modules omitted from npm pack.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { build as bundle } from "esbuild";
import { buildWheel } from "./wheel.mjs";
import { startServer } from "./server.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const env = { ...process.env, DATASETTE_LITE_CACHE: process.env.DATASETTE_LITE_CACHE || path.join(root, ".cache") };
const readJSON = async (file) => JSON.parse(await fs.readFile(file, "utf8"));

// The plugin exercises all three parts of plugin support in a browser. The
// stylesheet sets a computed style, the script calls a new API endpoint and
// writes its response into the document.
const plugin = `
from datasette import hookimpl
from datasette.utils.asgi import Response

@hookimpl
def extra_css_urls(datasette):
    return [datasette.urls.path("/-/probe.css")]

@hookimpl
def extra_js_urls(datasette):
    return [datasette.urls.path("/-/probe.js")]

async def css():
    return Response("body { --probe: yes; }", content_type="text/css")

async def js(datasette):
    url = datasette.urls.path("/-/probe.json")
    return Response(
        "fetch('" + url + "').then(r => r.json()).then(d => document.body.dataset.probe = d.message)",
        content_type="application/javascript"
    )

async def data():
    return Response.json({"message": "ready"})

@hookimpl
def register_routes():
    return [("^/-/probe[.]css$", css), ("^/-/probe[.]js$", js), ("^/-/probe[.]json$", data)]
`;

test("installed CLI builds a static site with plugin assets and API from a locked bundle", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "datasette-lite-install-"));
  t.after(() => fs.rm(cwd, { force: true, recursive: true }));
  const { stdout } = await run("npm", ["pack", "--json", "--pack-destination", cwd], { cwd: root });
  const [{ filename, files }] = JSON.parse(stdout);
  assert(files.some((item) => item.path === "dist/LICENSE"));
  assert(!files.some((item) => ["build/land.py", "dist/pyodide/land.geojson", "dist/pyodide/land-license.txt"].includes(item.path)));
  assert(!files.some((item) => item.path === "dist/online.js"));
  assert(!files.some((item) => /playground|micropip|__pycache__|\/edit\/|\/node\.js$/.test(item.path)));
  await fs.writeFile(path.join(cwd, "package.json"), '{"private": true}');
  await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund",
    "--offline", "--cache", path.join(cwd, "empty-cache"), "./" + filename], { cwd });
  const cli = path.join(cwd, "node_modules/.bin/datasette-lite");
  const light = path.join(cwd, "light");
  await run(cli, ["build", "--lightweight", "--output", light], { cwd, env });
  assert.deepEqual(await fs.readdir(light), ["index.html"]);
  const host = await fs.readFile(path.join(light, "index.html"), "utf8");
  const pkg = await readJSON(path.join(root, "package.json"));
  // A private checkout documents a published version. In a release, all
  // examples in the installed README must match the package being shipped.
  const readme = await fs.readFile(path.join(cwd, "node_modules/datasette-lite/README.md"), "utf8");
  const install = readme.match(/^npm install datasette-lite@(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/m);
  assert(install, "Expected a versioned npm install command");
  if (!pkg.private) assert.equal(install[1], pkg.version);
  const cdnBase = `https://unpkg.com/datasette-lite@${install[1]}/dist/`;
  assert(readme.includes(`src="${cdnBase}datasette-lite.js"`));
  assert(readme.includes(`importScripts("${cdnBase}sw.js")`));
  assert.match(readme, /<datasette-lite csv="https:\/\/[^"]+\/nyc_squirrels\.csv" path="\/data\/nyc_squirrels">/);
  assert(host.includes(`https://unpkg.com/datasette-lite@${pkg.version}/dist/datasette-lite.js`));
  assert(!host.includes("datasette.io"));
  assert.match(host, /<datasette-lite /);
  await assert.rejects(run(cli, ["build", "--lightweight", "--stable", "--output", light], { cwd }), /only --output/);
  const dist = path.join(cwd, "out");
  const lock = path.join(cwd, "node_modules/datasette-lite/dist/datasette-lite.lock.json");
  const src = path.join(cwd, "datasette_probe.py");
  await fs.writeFile(src, plugin);
  const wheel = await buildWheel(cwd, "datasette-probe", src);
  const build = (...args) => run(cli, ["build", "--output", dist, ...args], { cwd, env });
  await build("--lock", lock, "--install", wheel);
  const manifest = await readJSON(path.join(dist, "manifest.json"));
  assert.deepEqual(manifest.plugins, ["datasette-probe"]);
  assert.equal(manifest.playground, false);
  await assert.rejects(build("--playground"), /separate output directories/);
  assert(!("micropip" in manifest.packages));
  const emitted = await readJSON(path.join(dist, "datasette-lite.lock.json"));
  assert.equal(emitted.packages.datasette.version, manifest.datasette);
  assert(!JSON.stringify(emitted).includes(cwd));

  // A bad artifact must fail before any files in a previous build change.
  emitted.packages.datasette.sha256 = "0".repeat(64);
  await fs.writeFile(path.join(cwd, "bad.lock"), JSON.stringify(emitted));
  await assert.rejects(build("--lock", "bad.lock"), /SHA-256 mismatch/);
  assert.deepEqual(await readJSON(path.join(dist, "manifest.json")), manifest);

  const { server, origin } = await startServer({ distDir: dist });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const external = [];
  await page.context().route((url) => url.origin !== origin, (route) => {
    external.push(route.request().url());
    return route.abort();
  });
  await page.goto(origin + "/vendor/datasette-lite/index.html");
  await page.evaluate(() => document.querySelector("datasette-lite").ready.then(() => true));
  const frame = page.frameLocator("datasette-lite iframe");
  const body = frame.locator('body[data-probe="ready"]');
  assert.equal(await body.evaluate((el) => getComputedStyle(el).getPropertyValue("--probe").trim()), "yes");
  assert.equal(await frame.locator("table.rows-and-columns tbody tr").count(), 10);
  assert.deepEqual(external, []);

  // Bundle the public npm entry point, serving the worker and runtime files
  // separately at an explicit path relative to the application.
  await run(cli, ["copy-assets", path.join(dist, "assets")], { cwd });
  await bundle({
    stdin: { contents: 'import "datasette-lite";', resolveDir: cwd },
    bundle: true,
    format: "esm",
    outfile: path.join(dist, "app.js"),
  });
  await fs.writeFile(path.join(dist, "bundled.html"), `
    <script type="module" src="./app.js"></script>
    <datasette-lite assets="./assets/" path="/data/numbers">
      <script type="text/csv" data-table="numbers">n
42</script>
    </datasette-lite>`);
  await page.goto(origin + "/vendor/datasette-lite/bundled.html");
  await page.frameLocator("datasette-lite iframe").locator("td.col-n").waitFor();
  assert.deepEqual(await page.evaluate(() => document.querySelector("datasette-lite").query("select n from numbers")), [{ n: 42 }]);
  assert.deepEqual(external, []);

  // Exercise the generated host page across origins using a local substitute for UNPKG.
  const cdn = await startServer({
    distDir: path.join(cwd, "node_modules/datasette-lite/dist"),
    cors: true, hostname: "localhost",
  });
  t.after(() => cdn.server.close());
  const rewritten = host.replace(
    `https://unpkg.com/datasette-lite@${pkg.version}/dist/`,
    cdn.origin + "/vendor/datasette-lite/",
  );
  await fs.writeFile(path.join(dist, "light.html"), rewritten);
  const embed = await browser.newPage();
  await embed.goto(origin + "/vendor/datasette-lite/light.html");
  await embed.evaluate(() => document.querySelector("datasette-lite").ready.then(() => true));
  const rows = await embed.evaluate(() => document.querySelector("datasette-lite").query("select name from animals where legs = 8"));
  assert.deepEqual(rows, [{ name: "spider" }]);
});
