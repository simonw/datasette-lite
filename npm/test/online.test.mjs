import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { sha256 } from "../build/resolve.mjs";
import { startServer } from "./server.mjs";
import { buildWheel } from "./wheel.mjs";

test("--playground installs a pinned PyPI plugin and a wheel URL", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "datasette-lite-online-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const distDir = path.join(tmp, "playground");
  await promisify(execFile)(process.execPath,
    ["bin/datasette-lite.js", "build", "--playground", "--output", distDir],
    { cwd: new URL("../", import.meta.url) });

  // Run the actual installer, serving a small PyPI index locally. The pin
  // should choose 0.1 even though the index has a newer version.
  const files = new Map();
  async function wheel(name, version) {
    const source = path.join(tmp, name.replaceAll("-", "_") + ".py");
    await fs.writeFile(source, "from datasette import hookimpl\n");
    const file = await buildWheel(tmp, name, source, version);
    const filename = path.basename(file);
    const url = "https://files.pythonhosted.org/packages/" + filename;
    const body = await fs.readFile(file);
    files.set(url, body);
    return { filename, url, hashes: { sha256: sha256(body) } };
  }
  const name = "datasette-indexed";
  const pinned = await wheel(name, "0.1");
  const newer = await wheel(name, "0.2");
  const direct = await wheel("datasette-direct", "0.3");
  const index = "https://pypi.org/simple/" + name + "/";
  const url = direct.url + "?download=1";
  await fs.writeFile(path.join(distDir, "test.html"), `
    <script type="module" src="./datasette-lite.js"></script>
    <datasette-lite install="${name}==0.1 ${url}#sha256=${direct.hashes.sha256}"></datasette-lite>`);

  const { origin, server } = await startServer({ distDir });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = [];
  await page.context().route((uri) => uri.origin !== origin, (route) => {
    const href = route.request().url();
    requests.push(href);
    const headers = { "access-control-allow-origin": "*" };
    if (href === index) return route.fulfill({
      headers, contentType: "application/vnd.pypi.simple.v1+json",
      json: { name, files: [pinned, newer] },
    });
    const body = files.get(href.split("?")[0]);
    return body ? route.fulfill({ headers, body }) : route.abort();
  });
  await page.goto(origin + "/vendor/datasette-lite/test.html");
  const plugins = await page.locator("datasette-lite").evaluate(async el => {
    await el.ready;
    return (await el.fetch("/-/plugins.json")).json();
  });
  assert.deepEqual(requests.sort(), [index, pinned.url, url].sort());
  for (const [plugin, version] of [[name, "0.1"], ["datasette-direct", "0.3"]]) {
    assert.equal(plugins.find(item => item.name === plugin)?.version, version);
  }

  const error = await page.evaluate(async (url) => {
    const el = document.createElement("datasette-lite");
    el.setAttribute("install", url + "#sha256=" + "0".repeat(64));
    document.body.append(el);
    return el.ready.then(() => "", error => error.message);
  }, url);
  assert.match(error, /SHA-256 mismatch for datasette-direct/);
});
