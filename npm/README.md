# Datasette Lite web component

Embed [Datasette](https://datasette.io/) in a page, query it from JavaScript or build a static site with your own plugins. The package includes Pyodide, Python, SQLite, Datasette and their dependencies. The browser runs Python in a Web Worker. A service worker routes the UI's links, forms, plugin assets and API requests to that instance of Datasette.

**This is an unpublished preview.** Try the local build today. The [UNPKG example](#two-line-embed-from-unpkg) requires a published release.

## Try it locally

From the repository root, install dependencies and build the demo. Use Node.js 20 or newer for the package and Node.js 24 or newer for the full test suite.

```sh
cd npm
npm ci
npm run build
uv run python -m http.server --bind 127.0.0.1 --directory dist 8001
```

Open [the demo](http://127.0.0.1:8001/). It includes a sample SQLite database, inline CSV, a SQL query panel and file drops. Use **Appearance** to hide the header and footer or preview your own CSS. **Show embed HTML** gives you the markup to embed the sample database with those styles. The first build downloads packages. Once built, everything the demo needs is in `dist/`.

Serve the directory from HTTPS or a local development server, including at a subdirectory. Opening `index.html` via `file://` cannot register the service worker. Serve `.html` as HTML, `.js` and `.mjs` as JavaScript and `.wasm` as `application/wasm`. Keep the directory layout intact.

## Embed on your own site

Copy `dist/` into your site as `/datasette-lite/`. Put `animals.csv` next to the embedding page.

```html
<script type="module" src="/datasette-lite/datasette-lite.js"></script>
<datasette-lite csv="animals.csv" path="/data/animals" drop></datasette-lite>
```

The element reads the data URLs you provide, relative to the embedding page. Its runtime dependencies come from the package directory. Files on another origin must allow the request via CORS. To avoid external requests entirely, serve the package, data and any plugin assets from your own site. There is no installation telemetry.

### Use an npm project

Run `npm pack` in this directory after `npm run build`. In a separate project install the resulting tarball and copy the browser files into your static assets directory.

```sh
npm install /path/to/datasette-lite-0.1.0-prototype.0.tgz
npx datasette-lite copy-assets public/datasette-lite
```

In a browser entry point, `import "datasette-lite"` registers the element. Set `assets` to the public directory containing the copied service worker, Web Worker and Pyodide. This keeps those files in a known location even when a bundler moves the module.

```html
<datasette-lite assets="/datasette-lite/" src="/db/trees.db"></datasette-lite>
```

### Two-line embed from UNPKG

After publication replace `VERSION` with an exact published npm version in both examples. The lightweight build emits a page using the package's version.

```html
<script type="module" src="https://unpkg.com/datasette-lite@VERSION/dist/datasette-lite.js" referrerpolicy="no-referrer"></script>
<datasette-lite csv="animals.csv" path="/data/animals"></datasette-lite>
```

A service worker must be registered from its own origin. The element loads `frame.html` from that same package on UNPKG so the frame can register its sibling `sw.js`. The embedding page fetches the data files and passes their contents to the frame through a private `MessageChannel`. No CORS configuration is necessary for data hosted next to the embedding page.

UNPKG receives the asset requests and its code can access the data. There is no Datasette-operated relay or fallback. Self-host for control over the code and its origin. If a browser blocks third-party service workers or a site blocks embedded frames, self-host the package or place this single file at `/datasette-lite/sw.js` on your site.

```js
importScripts("https://unpkg.com/datasette-lite@VERSION/dist/sw.js");
```

Keep the UNPKG module tag and use `<datasette-lite service-worker="/datasette-lite/sw.js" csv="animals.csv"></datasette-lite>`. The UI then runs on your origin. Keep this worker in its own directory because its scope covers that directory. This option still fetches code from UNPKG.

## Component API

Each element has its own Python worker, data and Datasette session. The element leaves the outer page's query string, fragment and title alone. Set its height using CSS. The default is `36rem`. The shadow parts are `frame`, `loading`, `error`, `notice` and `drop`.

| Attribute | Meaning |
| --- | --- |
| `src` | One or more SQLite database URLs. The database name defaults to the file name without its extension. |
| `csv`, `tsv`, `json` | Import tables into the `data` database. JSON accepts arrays of objects, newline-delimited records, keyed objects and a nested list of records. |
| `path` | Initial Datasette path, including any query and fragment. Change this attribute to navigate after startup. |
| `hide` | Space-separated list of parts to hide. Accepts `header`, `footer` or both. Unknown names are ignored. |
| `css` | Custom stylesheet for the Datasette pages inside this component. |
| `drop` | Allow the user to drop local files on Datasette. |
| `memory` | Include Datasette's in-memory database. This is the default with no data sources. |
| `autoheight` | Resize to fit the document in same-origin mode. |
| `assets` | Package directory. Defaults to the directory containing the module. |
| `service-worker` | Optional same-origin worker script for the UI. |

Separate multiple URLs with whitespace and encode literal spaces as `%20`. For small tables use a child script of type `text/csv`, `text/tab-separated-values` or `application/json`. Optional `data-table` and `data-database` attributes control the destination.

```html
<datasette-lite path="/data/animals">
  <script type="text/csv" data-table="animals">
name,legs
cat,4
bird,2
spider,8
  </script>
</datasette-lite>
```

### Styling Datasette

```html
<datasette-lite src="demo.db" path="/demo/plants"
  hide="header footer"
  css="body { background: #edf8ee; } h1 { color: #16643b; }">
</datasette-lite>
```

The header includes the breadcrumbs and application menu. The page title, filters and table tools stay visible. Both attributes apply across navigation, including when the package runs in a cross-origin frame. Change or remove either attribute to update the current page without restarting Datasette.

```js
const lite = document.querySelector("datasette-lite");
lite.setAttribute("hide", "footer");
lite.removeAttribute("css");
```

Only use CSS you trust. Stylesheets can load external resources such as fonts and images. The component leaves the surrounding page and other instances alone and never reads styles from the host URL.

### Programmatic configuration

Assign `element.options` **before connecting** the element. These options replace the startup attributes and inline data. See [the TypeScript definitions](https://github.com/simonw/datasette-lite/blob/main/npm/src/datasette-lite.d.ts) for the full browser API.

```js
import "datasette-lite";

const element = document.createElement("datasette-lite");
element.options = {
  assets: "/datasette-lite/",
  csv: [{ text: "name,legs\ncat,4\nbird,2", table: "animals" }],
  path: "/data/animals",
};
element.addEventListener("datasette-navigate", event => console.log(event.detail.path));
document.body.append(element);
await element.ready;

const rows = await element.query("select name from animals where legs = :n", {
  database: "data", params: { n: "4" },
});
console.log(rows);
```

Startup options `databases`, `csv`, `tsv` and `json` are arrays of URL strings, files, blobs or objects with `url`, `file` or `data` (bytes). Table imports also accept `text`. Use `name` to name a SQLite database and `table` and `database` to name an import destination. For delimited text, `textOnly: true` preserves values such as leading zeroes and `delimiter` selects comma, semicolon or tab. The deployment options are `assets` and `serviceWorker`. The `path`, `hide` and `css` options accept strings and can also be changed using live attributes.

### Methods and events

`element.ready` resolves when the API is ready. Wait for `datasette-navigate` to observe an actual UI route. `element.path` gives the last reported path and `element.mode` is `"local"` or `"frame"` while running.

| Method | Result |
| --- | --- |
| `navigate(path, { replace })` | Show a path inside this instance. The optional `replace` flag replaces the current iframe history entry. |
| `await query(sql, { database, params })` | Rows as objects from Datasette's read-only query API. Without a database, chooses the first user database if available. |
| `await fetch(path, init)` | A `Response` from Datasette. Pass an internal path such as `/data/animals.json` and an optional `AbortSignal` in `init.signal`. The local API streams responses. The cross-origin frame API buffers the response before sending it to the host. |
| `await add(item)` | Import one source with `type` set to `"database"`, `"csv"`, `"tsv"` or `"json"`. Returns `{ database, table }` with `table: null` for a database. |
| `await addFile(file, options)` | Detect SQLite by its file header or CSV, TSV, JSON, JSONL or NDJSON by extension. Optionally override `type`, names or parsing options. The element navigates to the result. |
| `await readDatabase(name)` | A SQLite backup as a `Uint8Array`. The backup can include undo history and deleted values. |
| `terminate()` | Stop the worker and release this instance. Removing the element also stops it after a microtask. Export any work you need first. |

Listen on the element itself. Each custom event carries its payload in `event.detail`.

| Event | Payload |
| --- | --- |
| `datasette-ready` | Manifest with the versions of Datasette, Pyodide, Python, SQLite, packages and bundled plugins |
| `datasette-log` | One startup progress message |
| `datasette-error` | An `Error` describing a startup or API failure |
| `datasette-navigate` | `{ path, title }`, including the iframe's query string and fragment in `path` |
| `datasette-sources-changed` | `{ sources }` after a successful addition. No file contents are included. Local mode includes HTTP(S) URLs only for sources explicitly marked `shareable: true`. |
| `datasette-database-changed` | `{ database, revision }` after a database change |

The fixed browser build has no runtime installer. Startup SQL, remote metadata, configuration, root access, alternate Datasette revisions and package selection are unavailable. Treat deployment paths and application options as trusted publisher input.

The component and the browser API disable signed API tokens on Datasette versions that support `allow_signed_tokens`. The embedding page's URL cannot enable them.

### Run in a browser without the UI

`DatasetteLite.start()` supplies `query`, `fetch`, `add`, `addFile`, `readDatabase` and `terminate` without registering a service worker. Pass `assets` when using a bundler. With a direct module import the assets can live next to that module.

```js
import { DatasetteLite } from "datasette-lite";

const ds = await DatasetteLite.start({
  assets: "/datasette-lite/",
  json: [{ text: '[{"name":"cat","legs":4}]', table: "animals" }],
});
try {
  console.log(await ds.query("select * from animals"));
  const bytes = await ds.readDatabase("data");
  console.log(bytes.byteLength);
} finally {
  ds.terminate();
}
```

Alternatively construct `new DatasetteLite(options)`, attach listeners for `log`, `error`, `sources-changed` and `database-changed`, then await `ds.ready`. For a custom iframe on your own origin, pass `ui: true` and use `ds.appUrl("/data/animals")` as the iframe URL.

## Build a custom distribution

These commands run in `npm/` in a source checkout. From a project with the tarball installed, replace `node bin/datasette-lite.js` with `npx datasette-lite`.

```sh
node bin/datasette-lite.js build --install datasette-charts --output .cache/charts
node bin/datasette-lite.js build --lock .cache/charts/datasette-lite.lock.json --output .cache/rebuilt
node bin/datasette-lite.js info
```

`build` defaults to `dist/` and the checked-in `build/default.lock.json`. The default build with Datasette 1.0a48 and Pyodide 314.0.8 takes about 16 MiB on disk or 9 MiB with gzip. The output includes `manifest.json` with versions and `datasette-lite.lock.json` with dependency sources and SHA-256 hashes. The builder packs Python packages into a single archive, boots Datasette with network fetching disabled, runs a query, renders a table and reports raw and compressed sizes. `info` describes the package's own `dist/`.

| Build flag | Effect |
| --- | --- |
| `--install REQUIREMENT` | Resolve a plugin from PyPI or include a local wheel. Repeat for more plugins. |
| `--datasette VERSION` | Choose a release or provide a reviewed local wheel instead of a version number. |
| `--stable` | Prefer stable releases when resolving. |
| `--update` | Resolve a fresh set of dependencies. |
| `--lock FILE` | Replay a previous build and verify the artifacts. A local plugin wheel can be added if its dependencies are already present. |
| `--output DIR` | Write a dedicated static directory. Use separate directories for different targets. |
| `--refresh` | Update application files in a previous build during development. Reuse its interpreter and dependencies. |
| `--lightweight` | Generate only a host page loading this exact package version from UNPKG. Requires publication and network access. |

The build cache defaults to `.cache/pyodide-VERSION/`. Set `DATASETTE_LITE_CACHE` to change its parent. Keep any local wheels alongside the lock in your build system and restore them to this cache for replay. Missing public wheels require network access.

Review each plugin, including code it loads in the browser. A plugin may depend on an external script, map service, font or API even if its wheel bundles successfully. Test the actual features you need without network access before advertising an offline distribution.

## Tests

Run these commands in `npm/` after `npm ci` and `npm run build`.

```sh
npx playwright install chromium
npm test
```

Run `node --test test/browser.test.mjs` for just the browser component. To exercise another engine install its Playwright binary and use `BROWSER=firefox` or `BROWSER=webkit`. The browser tests use separate local sites for the host and simulated CDN, check self-hosting, plugin resources and streaming, and block requests outside the test servers. The build tests install a packed tarball in a clean project and exercise the browser entry point in an esbuild bundle. The two-line embed still needs a test against UNPKG once the package is published.
