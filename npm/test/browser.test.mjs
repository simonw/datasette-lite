// Runs the built package in Chromium with every request that is not to the
// local test server blocked - and fails if anything tried.
//
// Optionally set BROWSER=firefox or BROWSER=webkit to exercise another engine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import playwright from "playwright";
import { after, before, test } from "node:test";

import { fileURLToPath } from "node:url";

import { startServer } from "./server.mjs";
import { buildWheel } from "./wheel.mjs";

const engine = process.env.BROWSER || "chromium";
const root = fileURLToPath(new URL("../", import.meta.url));

let browser, site, cdn;
const external = [];

before(async () => {
  // A site with no CORS headers, and a "CDN" that sends them. localhost and
  // 127.0.0.1 are different sites, not just different origins, so the CDN is
  // a third party to the page - as a real one is.
  [site, cdn] = await Promise.all([startServer({ hostname: "localhost" }), startServer({ cors: true })]);
  browser = await playwright[engine].launch({ executablePath: process.env.BROWSER_EXECUTABLE });
});
after(async () => {
  await browser?.close();
  site.server.close();
  cdn.server.close();
});

async function openPage(url, init) {
  const context = await browser.newContext();
  await context.route(
    // WebKit also routes local blob: imports for cross-origin module workers.
    (url) => !["blob:", "data:"].includes(url.protocol) && !["127.0.0.1", "localhost"].includes(url.hostname),
    (route) => {
      external.push(route.request().url());
      return route.abort();
    },
  );
  const page = await context.newPage();
  if (init) await page.addInitScript(init);
  page.on("pageerror", (error) => console.error("pageerror:", error.message));
  await page.goto(url);
  return page;
}

const ready = (page, id) =>
  page.evaluate((elementId) => document.getElementById(elementId).ready.then(() => true), id);

async function assertPlugins(element, expected) {
  const { names, registered } = await element.evaluate(async (el) => {
    const plugins = await (await el.fetch("/-/plugins.json")).json();
    return {
      names: el.datasette.manifest.plugins,
      registered: Object.fromEntries(plugins.map(p => [p.name, p.version])),
    };
  });
  assert.deepEqual(names, Object.keys(expected));
  assert.deepEqual(registered, expected);
}

// Resolves with the detail of the first datasette-navigate event whose path
// matches. Not simply the next event: the iframe's load event for the page
// before can still be on its way when a test has already found its content.
const navigationTo = (page, id, pattern) =>
  page.evaluate(
    ([elementId, source]) =>
      new Promise((resolve) => {
        const element = document.getElementById(elementId);
        element.addEventListener("datasette-navigate", function listener(event) {
          if (new RegExp(source).test(event.detail.path)) {
            element.removeEventListener("datasette-navigate", listener);
            resolve(event.detail);
          }
        });
      }),
    [id, pattern.source],
  );

// Check both a directly embedded Datasette and the nested cross-origin frame.
const headingColor = (frame) => frame.locator("h1").first().evaluate(el => getComputedStyle(el).color);
async function changeStyles(page, id, frame) {
  await page.waitForFunction(id => document.getElementById(id).path === "/demo/plants", id);
  assert.equal(await headingColor(frame), "rgb(12, 34, 56)");
  assert.equal(await frame.locator(".not-footer > header").isVisible(), false);
  assert.equal(await frame.locator("body > footer").isVisible(), false);

  // The heading must survive a live style update, even inside the CDN frame.
  const heading = await frame.locator("h1").first().elementHandle();
  await page.locator("#" + id).evaluate(el => {
    el.setAttribute("css", 'body { --sample: "</style><meta id=unexpected>"; } h1 { color: rgb(65, 43, 21); }');
    el.setAttribute("hide", "footer\th1"); // Unknown tokens are not selectors.
  });
  await frame.locator(".not-footer > header").waitFor();
  assert.equal(await heading.isVisible(), true);
  assert.equal(await headingColor(frame), "rgb(65, 43, 21)");
  assert.equal(await frame.locator("#unexpected").count(), 0);
  assert.equal(await frame.locator("body > footer").isVisible(), false);
}

async function resetStylesAfterNavigation(element, frame) {
  assert.equal(await headingColor(frame), "rgb(65, 43, 21)");
  assert.equal(await frame.locator("body > footer").isVisible(), false);
  await element.evaluate(el => {
    el.removeAttribute("css");
    el.removeAttribute("hide");
  });
  await frame.locator("body > footer").waitFor();
  assert.notEqual(await headingColor(frame), "rgb(65, 43, 21)");
}

test("two elements on a page outside the package directory", async (t) => {
  const page = await openPage(`${site.origin}/pages/embed.html?install=datasette-charts&root=1&s.allow_signed_tokens=on&hide=footer&css=h1%7Bdisplay:none%7D#/untouched`);
  await Promise.all([ready(page, "one"), ready(page, "two")]);
  const one = page.frameLocator("#one iframe");
  const two = page.frameLocator("#two iframe");

  await t.test("the host URL cannot enable signed API tokens", async () => {
    const settings = await page.locator("#one").evaluate(async el => (await el.fetch("/-/settings.json")).json());
    assert.equal(settings.allow_signed_tokens, false);
  });

  await t.test("install deduplicates whitespace-separated names per element and ignores the host URL", async () => {
    await assertPlugins(page.locator("#one"), { "datasette-charts": "0.5a0", "datasette-maplibre": "0.1a0" });
    await assertPlugins(page.locator("#two"), {});
    await one.locator("#datasette-charts summary").waitFor();
  });

  await t.test("install rejects unknown, conflicting or unsupported requirements", async () => {
    for (const [name, expected] of [
      ["unknown-plugin", /Plugin not available in this build/],
      ["datasette-charts==0.3", /Available: .*datasette-charts==0.3a0/],
      ["https://example.org/datasette_charts-0.5a0-py3-none-any.whl", /Plugin not available in this build/],
      ["datasette-charts==0.5a0 datasette_charts==0.3a0", /Conflicting plugin requirements/],
      ["datasette-charts>=0.3", /Invalid plugin/],
      ["file:///tmp/plugin-1-py3-none-any.whl", /Invalid plugin/],
    ]) {
      const error = await page.evaluate(async (name) => {
        const el = document.createElement("datasette-lite");
        el.setAttribute("install", "datasette-maplibre " + name);
        document.body.append(el);
        const error = await el.ready.catch(e => e.message);
        el.remove();
        return error;
      }, name);
      assert.match(error, expected);
    }
  });

  await t.test("each shows its own data", async () => {
    await one.locator("table.rows-and-columns").waitFor();
    assert.equal(await one.locator("table.rows-and-columns tbody tr").count(), 10);
    // The host page's query string cannot change privileges.
    assert.equal(await one.locator("text=Insert row").count(), 0);
    // Inline TSV, CSV and JSON all landed in the "data" database
    await two.locator("h1").waitFor();
    for (const name of ["animals", "colours", "notes"]) {
      await two.locator(`a[href$="/data/${name}"]`).first().waitFor();
    }
    await page.waitForFunction(() => document.getElementById("two").path === "/data");
    assert.deepEqual(await page.evaluate(() => document.getElementById("two").query("select body from notes")), [{ body: "from TSV" }]);
  });

  await t.test("hide and css are scoped to one element and ignore the host URL", async () => {
    await changeStyles(page, "one", one);
    assert.equal(await two.locator("body > footer").isVisible(), true);
    assert.equal(await two.locator("h1").first().isVisible(), true);
    assert.notEqual(await headingColor(two), "rgb(65, 43, 21)");
  });

  await t.test("links, forms and Datasette's own JavaScript work inside the element", async () => {
    let navigated = navigationTo(page, "one", /^\/demo\/gardens\/1$/);
    await one.locator('a[href$="/demo/gardens/1"]').first().click();
    await navigated;
    await one.locator("text=Kitchen plot").first().waitFor();
    await resetStylesAfterNavigation(page.locator("#one"), one);

    // A GET form: the SQL editor (CodeMirror, served from the wheel)
    await page.evaluate(() => document.getElementById("one").navigate("/demo"));
    await one.locator(".cm-content").waitFor();
    navigated = navigationTo(page, "one", /^\/demo\/-\/query\?sql=/);
    await one.locator('form.sql input[type="submit"]').first().click();
    await navigated;

    // The other element has not moved
    assert.equal(await page.evaluate(() => document.getElementById("two").path), "/data");
  });

  await t.test("the page can query and export but cannot write as root", async () => {
    const result = await page.evaluate(async () => {
      const element = document.getElementById("one");
      const insert = await element.fetch("/demo/plants/-/insert", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ row: { common_name: "Kale", height_cm: 50 } }),
      });
      const bytes = await element.readDatabase("demo");
      return {
        status: insert.status,
        rows: await element.query("select count(*) as n from plants"),
        magic: new TextDecoder().decode(bytes.slice(0, 15)),
        // The other instance is independent and also refuses writes
        denied: (await document.getElementById("two").fetch("/data/animals/-/insert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ row: { name: "ant", legs: 6 } }),
        })).status,
      };
    });
    assert.deepEqual(result, { status: 403, rows: [{ n: 10 }], magic: "SQLite format 3", denied: 403 });
  });

  await t.test("a file can be added while Datasette is running", async () => {
    const navigated = navigationTo(page, "two", /^\/data\/rain$/);
    const added = await page.evaluate(() =>
      document.getElementById("two").addFile(new File(["day,mm\nMon,3\nTue,0"], "rain.csv")),
    );
    assert.deepEqual(added, { database: "data", table: "rain" });
    await navigated;
    assert.equal(await two.locator("table.rows-and-columns tbody tr").count(), 2);
  });

  await t.test("adding typed data emits one change event per commit and never reports file contents", async () => {
    const result = await page.evaluate(async () => {
      const ds = document.querySelector("#two");
      const changes = [], sources = [], errors = [];
      ds.addEventListener("datasette-database-changed", (e) => changes.push(e.detail));
      ds.addEventListener("datasette-sources-changed", (e) => sources.push(e.detail.sources));
      ds.addEventListener("datasette-error", (e) => errors.push(e.detail.message));
      const added = await ds.add({ type: "tsv", text: "name\tcode\nUna\t001", table: "names", textOnly: true });
      const rows = await ds.query("select code from names");
      await ds.add({ type: "sql", text: "select 1" }).catch(() => {});
      if ("setPlugins" in ds) throw new Error("Unexpected runtime plugin API");
      await ds.fetch("/../outside").catch(() => {});
      return { changes, sources, errors, added, rows, path: ds.path };
    });
    assert.deepEqual(result.added, { database: "data", table: "names" });
    assert.deepEqual(result.rows, [{ code: "001" }]);
    assert.equal(result.changes.length, 1);
    assert.equal(result.changes[0].database, "data");
    assert.equal(typeof result.changes[0].revision, "number");
    assert.equal(result.sources.length, 1);
    assert.equal(result.sources[0].length, 5);
    assert.deepEqual(result.sources[0].at(-1), { type: "tsv", ...result.added });
    assert.doesNotMatch(JSON.stringify(result.sources), /Una|001|rain\.csv/);
    assert.equal(result.errors.length, 2);
    assert.equal(result.path, "/data/rain");
  });

  await t.test("iframe fragment operations leave host history and title untouched", async () => {
    const fragment = navigationTo(page, "two", /^\/data\/rain#details$/);
    await two.locator("body").evaluate((el) => el.ownerDocument.defaultView.history.replaceState({}, "", "#details"));
    await fragment;
    assert.equal(await page.title(), "Two Datasettes on one page, outside the package's directory");
    assert.equal(new URL(page.url()).hash, "#/untouched");
  });

  await t.test("moving an instance keeps its data and removing it terminates the worker", async () => {
    const result = await page.evaluate(async () => {
      const el = document.querySelector("#two");
      const instance = el.datasette;
      document.body.prepend(el);
      const rows = await el.query("select count(*) as n from rain");
      const preserved = el.datasette === instance;
      el.remove();
      await Promise.resolve();
      return { rows, preserved, disposed: el.datasette === null, stopped: await instance.query("select 1").catch((error) => error.message) };
    });
    assert.equal(result.preserved, true);
    assert.equal(result.disposed, true);
    assert.deepEqual(result.rows, [{ n: 2 }]);
    assert.match(result.stopped, /stopped/);
  });

  await page.context().close();
});

test("the demo previews hide and css and copies reusable HTML", async () => {
  const page = await openPage(`${site.origin}/vendor/datasette-lite/index.html`);
  const frame = page.frameLocator("#ds iframe");
  const header = frame.locator(".not-footer > header");
  const footer = frame.locator("body > footer");
  await header.waitFor();
  await page.getByLabel("Hide header").check();
  await header.waitFor({ state: "hidden" });
  assert.equal(await footer.isVisible(), true);
  await page.getByLabel("Hide footer").check();
  await footer.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Try example" }).click();
  const css = page.getByLabel("Custom CSS");
  assert.match(await css.inputValue(), /h1/);
  const custom = 'h1 { color: navy; font-family: "Georgia"; }';
  await css.fill(custom);
  await page.getByText("Show embed HTML").click();
  const embed = page.locator("#embed");
  const attributes = await embed.evaluate(pre => {
    const doc = new DOMParser().parseFromString(pre.textContent, "text/html");
    const el = doc.querySelector("datasette-lite");
    return [el.getAttribute("hide"), el.getAttribute("css")];
  });
  assert.deepEqual(attributes, ["header footer", custom]);

  // Exercise both outcomes without touching the system clipboard.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { async writeText(text) { this.copied = text; } },
    });
  });
  const copy = page.getByRole("button", { name: "Copy to clipboard" });
  const status = page.locator("#copy-status");
  await copy.click();
  assert.equal(await status.textContent(), "Copied!");
  assert.equal(await page.evaluate(() => navigator.clipboard.copied), await embed.textContent());

  await frame.locator('a[href$="/demo/gardens/1"]').first().click();
  await page.waitForFunction(() => document.querySelector("#ds").path === "/demo/gardens/1");
  assert.equal(await headingColor(frame), "rgb(0, 0, 128)");
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  assert.equal(await status.textContent(), "");
  await header.waitFor();
  await footer.waitFor();
  assert.equal(await css.inputValue(), "");
  assert.notEqual(await headingColor(frame), "rgb(0, 0, 128)");
  assert.equal(await page.locator("#path").textContent(), "/demo/gardens/1");

  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new Error("Clipboard denied"); };
  });
  await copy.click();
  assert.match(await status.textContent(), /manually/);
  assert.equal(await page.evaluate(() => getSelection().toString()), await embed.textContent());
  await page.context().close();
});

test("the demo runs both plugins and accepts a locked wheel URL and a pin", async () => {
  const page = await openPage(`${site.origin}/vendor/datasette-lite/index.html`);
  const element = page.locator("#ds");
  await page.getByRole("button", { name: "Try both" }).click();
  await ready(page, "ds");
  await assertPlugins(element, { "datasette-charts": "0.5a0", "datasette-maplibre": "0.1a0" });
  const frame = page.frameLocator("#ds iframe");
  await frame.locator("#datasette-charts summary").waitFor();
  const style = await frame.locator("body").evaluate(() => window.datasette.maplibre.style);
  assert.equal(style.sources.land.data, site.origin + "/vendor/datasette-lite/pyodide/land.geojson");
  await page.getByText("Show embed HTML").click();
  const embed = page.locator("#embed");
  assert.match(await embed.textContent(), /install="datasette-charts datasette-maplibre"/);

  const install = "datasette-charts==0.3a0 ./pyodide/datasette_maplibre-0.1a0-py3-none-any.whl";
  await page.getByLabel("Plugins", { exact: true }).fill(install);
  assert.ok((await embed.textContent()).includes(install.replace("./", site.origin + "/vendor/datasette-lite/")));
  await page.getByRole("button", { name: "Restart demo" }).click();
  await ready(page, "ds");
  await assertPlugins(element, { "datasette-charts": "0.3a0", "datasette-maplibre": "0.1a0" });
  await element.evaluate(el => el.add({ type: "csv", table: "notes", text: "note\nhello" }));
  const dialog = page.waitForEvent("dialog");
  const clicked = page.getByRole("button", { name: "Try both" }).click();
  await (await dialog).dismiss();
  await clicked;
  assert.deepEqual(await element.evaluate(el => el.query("select * from notes", { database: "data" })), [{ note: "hello" }]);
  await page.context().close();
});

test("the component ignores and preserves the host fragment", async () => {
  const page = await openPage(`${site.origin}/vendor/datasette-lite/index.html#/demo/gardens`);
  await ready(page, "ds");
  const frame = page.frameLocator("#ds iframe");
  await frame.locator("table.rows-and-columns").waitFor();
  await page.waitForFunction(() => document.querySelector("#ds").path === "/demo/plants");
  await frame.locator('a[href$="/demo/gardens/1"]').first().click();
  await page.waitForFunction(() => document.querySelector("#ds").path === "/demo/gardens/1");
  assert.equal(new URL(page.url()).hash, "#/demo/gardens");
  const errors = await page.evaluate(async () => {
    const results = [];
    for (const [key, value] of Object.entries({ install: ["my-plugin"], ref: "main", metadata: "file.json", root: true })) {
      const el = document.createElement("datasette-lite");
      el.options = { [key]: value };
      el.addEventListener("datasette-error", (event) => results.push(event.detail.message));
      document.body.append(el);
      await el.ready.catch(() => {});
      if (!el.shadowRoot.querySelector("button")) throw new Error("No retry action");
      el.remove();
    }
    return results;
  });
  assert.deepEqual(errors, [
    "install must be a string",
    ...["ref", "metadata", "root"].map((name) => "Unsupported Datasette Lite option: " + name),
  ]);
  // Inline CSV in the demo page
  assert.equal(
    (await page.evaluate(() => document.getElementById("ds").query("select count(*) as n from harvests", { database: "data" })))[0].n,
    4,
  );
  await page.context().close();
});

test("without a UI the package can be loaded from another origin", async () => {
  const page = await openPage(
    `${site.origin}/pages/headless.html?cdn=${encodeURIComponent(cdn.origin + "/vendor/datasette-lite/")}`,
  );
  await page.waitForFunction(() => window.result);
  const result = await page.evaluate(() => window.result);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.plugins, ["datasette-maplibre"]);
  assert.deepEqual(result.rows, [{ legs: 6 }]);
  // No service worker was needed, or registered
  assert.equal(result.registrations, 0);
  await page.context().close();
});

// What a page can do with the element, whichever way the UI is shown
async function exercise(page) {
  const progress = await page.evaluate(() => window.progress);
  assert.ok(progress.length);
  assert.doesNotMatch(progress.join("\n"), /private-source/);
  return page.evaluate(async () => {
    const element = document.getElementById("ds");
    const insert = await element.fetch("/demo/plants/-/insert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ row: { common_name: "Kale", height_cm: 50 } }),
    });
    const added = await element.addFile(new File(["day,mm\nMon,3"], "rain.csv"));
    const sources = [];
    element.addEventListener("datasette-sources-changed", (event) => sources.push(event.detail.sources));
    const inline = await element.add({ type: "csv", url: "data:text/csv,name%0Asecret-row", shareable: true });
    return {
      inline,
      privateSourceInEvent: /secret-row|private-source/.test(JSON.stringify(sources)),
      insert: insert.status,
      plants: (await element.query("select count(*) as n from plants", { database: "demo" }))[0].n,
      animals: (await element.query("select sum(legs) as n from animals", { database: "data" }))[0].n,
      added,
      magic: new TextDecoder().decode((await element.readDatabase("demo")).slice(0, 15)),
      registrations: (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname),
    };
  });
}
const EXPECTED = {
  inline: { database: "data", table: "table" },
  privateSourceInEvent: false,
  insert: 403,
  plants: 10,
  animals: 6,
  added: { database: "data", table: "rain" },
  magic: "SQLite format 3",
};

test("from a CDN with no files on the site: Datasette runs in the package's frame.html", async () => {
  const cdnAssets = `${cdn.origin}/vendor/datasette-lite/`;
  const page = await openPage(`${site.origin}/pages/cdn.html?cdn=${encodeURIComponent(cdnAssets)}`);
  await page.waitForFunction(() => document.getElementById("ds"));
  await ready(page, "ds");
  assert.equal(await page.evaluate(() => document.getElementById("ds").mode), "frame");
  await assertPlugins(page.locator("#ds"), { "datasette-charts": "0.3a0" });
  // The element's iframe is the CDN's page; Datasette is an iframe inside that
  const outer = page.frameLocator("#ds iframe");
  assert.equal(await page.locator("#ds iframe").getAttribute("src"), cdnAssets + "frame.html");
  const datasette = outer.frameLocator("datasette-lite iframe");
  await datasette.locator("table.rows-and-columns tbody tr").first().waitFor();
  assert.equal(await datasette.locator("table.rows-and-columns tbody tr").count(), 10);
  assert.equal(await datasette.locator("text=Insert row").count(), 0);
  await changeStyles(page, "ds", datasette);

  // Navigation inside the frame reaches the page as an event
  const navigated = navigationTo(page, "ds", /^\/demo\/gardens\/1$/);
  await datasette.locator('a[href$="/demo/gardens/1"]').first().click();
  await navigated;
  assert.equal(new URL(page.url()).hash, "");
  await resetStylesAfterNavigation(page.locator("#ds"), datasette);
  // ...and the page can send it somewhere
  const back = navigationTo(page, "ds", /^\/demo$/);
  await page.evaluate(() => document.getElementById("ds").navigate("/demo"));
  await back;

  // No service worker on the site itself
  assert.deepEqual(await exercise(page), { ...EXPECTED, registrations: [] });
  await page.context().close();
});

test("from a CDN with a one-line service worker file on the site", async () => {
  const cdnAssets = `${cdn.origin}/vendor/datasette-lite/`;
  const page = await openPage(`${site.origin}/pages/cdn.html?shim=1&cdn=${encodeURIComponent(cdnAssets)}`);
  await page.waitForFunction(() => document.getElementById("ds"));
  await ready(page, "ds");
  assert.equal(await page.evaluate(() => document.getElementById("ds").mode), "local");
  // Datasette's pages are on the site's own origin, under the directory of sw-shim.js
  const datasette = page.frameLocator("#ds iframe");
  await datasette.locator("table.rows-and-columns tbody tr").first().waitFor();
  assert.match(await page.evaluate(() => document.getElementById("ds").datasette.appUrl("/")), new RegExp(`^${site.origin}/pages/app/`));
  const navigated = navigationTo(page, "ds", /^\/demo\/gardens\/1$/);
  await datasette.locator('a[href$="/demo/gardens/1"]').first().click();
  await navigated;
  assert.deepEqual(await exercise(page), { ...EXPECTED, registrations: ["/pages/"] });
  await page.context().close();
});

test("a blocked third-party service worker gives self-hosting advice and a retry button", async () => {
  const cdnAssets = `${cdn.origin}/vendor/datasette-lite/`;
  const page = await openPage(`${site.origin}/pages/cdn.html?cdn=${encodeURIComponent(cdnAssets)}`, () => {
    if (window.parent !== window) {
      Object.defineProperty(navigator, "serviceWorker", { value: undefined });
    }
  });
  await page.waitForFunction(() => document.querySelector("#ds"));
  await assert.rejects(() => ready(page, "ds"), /service worker support.*self-hosting/);
  await page.locator("#ds .failed button", { hasText: "Retry" }).waitFor();
  await page.context().close();
});

test("responses are streamed: through the service worker, and from element.fetch()", async (t) => {
  // Plugins are supplied when building the distribution. Browsers never
  // install a wheel from a URL on the embedding page.
  const directory = await fs.mkdtemp(path.join(root, ".cache", "stream-browser-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const wheel = await buildWheel(
    directory,
    "datasette-lite-test-stream",
    fileURLToPath(new URL("../../tests/plugins/datasette_lite_test_stream.py", import.meta.url)),
  );
  const output = path.join(directory, "dist");
  const lock = path.resolve(process.env.TEST_DIST || path.join(root, "dist"), "datasette-lite.lock.json");
  execFileSync(process.execPath, ["bin/datasette-lite.js", "build", "--lock", lock, "--install", wheel, "--output", output], { cwd: root });
  const streamSite = await startServer({ distDir: output });
  t.after(() => streamSite.server.close());
  const page = await openPage(`${streamSite.origin}/pages/stream.html`);
  await ready(page, "ds");
  const frame = page.frameLocator("#ds iframe");
  await frame.locator("footer").waitFor();
  // The Datasette page itself, inside the element's iframe
  const datasette = page.frame({ url: /\/app\// });
  const state = () => page.evaluate(() => document.getElementById("ds").fetch("/-/test-stream-state").then((r) => r.json()));

  // Reads a stream with fetch(), noting when each piece arrived
  const readStream = (fetchFn) => `(async () => {
    const started = performance.now();
    const response = await (${fetchFn})("/-/test-stream?n=3&delay=0.3");
    const reader = response.body.getReader();
    const pieces = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pieces.push({ at: performance.now() - started, text: new TextDecoder().decode(value) });
    }
    return { type: response.headers.get("content-type"), pieces };
  })()`;
  const assertStreamed = (result) => {
    assert.equal(result.type, "text/event-stream");
    assert.equal(result.pieces.map((piece) => piece.text).join(""), "data: tick 0\n\ndata: tick 1\n\ndata: tick 2\n\n");
    // It arrived over time: the first piece well before the last
    assert.ok(result.pieces.length >= 2, `arrived in ${result.pieces.length} piece(s)`);
    const first = result.pieces[0].at;
    const last = result.pieces[result.pieces.length - 1].at;
    assert.ok(first < 400 && last - first > 400, `first at ${first}ms, last at ${last}ms`);
  };

  await t.test("a fetch() made by a Datasette page", async () => {
    // The page's base path, so the request goes through the service worker
    assertStreamed(await datasette.evaluate(readStream(
      `(path) => fetch(location.pathname.match(/^.*?\\/app\\/[^/]+/)[0] + path)`,
    )));
  });

  await t.test("an EventSource in a Datasette page", async () => {
    const events = await datasette.evaluate(() => new Promise((resolve, reject) => {
      const base = location.pathname.match(/^.*?\/app\/[^/]+/)[0];
      const source = new EventSource(base + "/-/test-stream?n=3&delay=0.2");
      const received = [];
      source.onmessage = (event) => {
        received.push(event.data);
        if (received.length == 3) {
          source.close();
          resolve(received);
        }
      };
      source.onerror = () => reject(new Error("EventSource failed"));
    }));
    assert.deepEqual(events, ["tick 0", "tick 1", "tick 2"]);
  });

  await t.test("element.fetch() from the host page", async () => {
    assertStreamed(await page.evaluate(readStream(`(path) => document.getElementById("ds").fetch(path)`)));
  });

  await t.test("AbortSignal cancels element.fetch() after the first packet", async () => {
    const before = await state();
    const error = await page.evaluate(async () => {
      const abort = new AbortController();
      const response = await document.getElementById("ds").fetch("/-/test-stream?n=50&delay=0.1", { signal: abort.signal });
      const reader = response.body.getReader();
      await reader.read();
      abort.abort();
      return reader.read().catch((e) => e.name);
    });
    assert.equal(error, "AbortError");
    await page.waitForFunction(
      (disconnected) => document.getElementById("ds").fetch("/-/test-stream-state")
        .then((r) => r.json()).then((s) => s.disconnected > disconnected),
      before.disconnected,
      { timeout: 10000 },
    );
  });

  await t.test("aborting a fetch() tells Datasette the client has gone", async () => {
    const before = await state();
    await datasette.evaluate(async () => {
      const base = location.pathname.match(/^.*?\/app\/[^/]+/)[0];
      const abort = new AbortController();
      const response = await fetch(base + "/-/test-stream?n=50&delay=0.1", { signal: abort.signal });
      await response.body.getReader().read();
      abort.abort();
    });
    await page.waitForFunction(
      (disconnected) =>
        document.getElementById("ds").fetch("/-/test-stream-state").then((r) => r.json()).then((s) => s.disconnected > disconnected),
      before.disconnected,
      { timeout: 10000 },
    );
    const after = await state();
    assert.ok(after.sent - before.sent < 20, `stopped sending, but sent ${after.sent - before.sent} more`);
  });

  await page.context().close();
});

test("nothing was requested from another host", () => {
  assert.deepEqual(external, []);
});
