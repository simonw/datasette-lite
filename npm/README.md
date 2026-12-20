# Datasette Lite web component

Embed [Datasette](https://datasette.io/) in a page, query it from JavaScript or build a static site with your own plugins. The package includes Pyodide, Python, SQLite, Datasette and their dependencies. The browser runs Python in a Web Worker. A service worker routes the UI's links, forms, plugin assets and API requests to that instance of Datasette.

## Two-line embed from UNPKG

Paste these two lines into a page served over HTTPS or localhost to explore 3,023 sightings from the [2018 Central Park Squirrel Census](https://github.com/rfordatascience/tidytuesday/blob/main/data/2019/2019-10-29/readme.md). You don't need to install anything or download a data file first.

```html
<script type="module" src="https://unpkg.com/datasette-lite@0.1.0-alpha.1/dist/datasette-lite.js"></script>
<datasette-lite csv="https://raw.githubusercontent.com/rfordatascience/tidytuesday/main/data/2019/2019-10-29/nyc_squirrels.csv" path="/data/nyc_squirrels"></datasette-lite>
```

Try the `primary_fur_color` facet. To use your own CSV, change `csv` to its URL and set `path` to `/data/` followed by the filename without `.csv`. Omit `path` to start on the Datasette home page.

The embedding page fetches the CSV and sends it to the package's `frame.html` through a private `MessageChannel`. The frame registers its own service worker on UNPKG. UNPKG receives the asset requests and its code can access the data. There is no Datasette-operated relay or fallback. For control over the code and its origin, [self-host the package](#embed-datasette-lite-in-another-page).

### If your browser blocks third-party service workers

Place this file at `/datasette-lite/sw.js` on your site.

```js
importScripts("https://unpkg.com/datasette-lite@0.1.0-alpha.1/dist/sw.js");
```

Add `service-worker="/datasette-lite/sw.js"` to the `<datasette-lite>` element above. The UI then runs on your origin. Keep this worker in its own directory because its scope covers that directory. This option still fetches code from UNPKG.

## Try it locally

From the repository root, install dependencies and build the demo. Use Node.js 20 or newer for the package and Node.js 24 or newer for the full test suite.

```sh
cd npm
npm ci
npm run build
uv run python -m http.server --bind 127.0.0.1 --directory dist 8001
```

Open [the demo](http://127.0.0.1:8001/). Under **Data sources**, you can switch off the sample SQLite database and the inline CSV independently. Edit a table name or its contents and click **Apply CSV** to reload the preview. CSV, TSV and JSON files under 10,000 bytes are embedded in the copied HTML unless their contents would interfere with HTML parsing. Place larger files, SQLite databases and any other files referenced by relative URL alongside the embedding page.

Use **Appearance** to hide the header and footer, fit the component to the page height or preview your own CSS. Click **Try both** under **Plugins** to see Charts and MapLibre on the gardens table. **Embed HTML** updates as you navigate. Copy it to use the component from UNPKG. For **Auto height**, also save the one-line service worker shown below the snippet.

The **JavaScript REPL** runs code on the page. Use `ds` to interact with the component and `_` for the last result. Try `await ds.query("select * from plants", { database: "demo" })`. Press Enter to run, Shift+Enter for another line and the up or down arrow to recall commands. The first build downloads packages. Once built, everything the default demo needs is in `dist/`.

Serve the directory from HTTPS or a local development server, including at a subdirectory. Opening `index.html` via `file://` cannot register the service worker. Serve `.html` as HTML, `.js` and `.mjs` as JavaScript and `.wasm` as `application/wasm`. Keep the directory layout intact.

## Embed on your own site

Copy `dist/` into your site as `/datasette-lite/`.

```html
<script type="module" src="/datasette-lite/datasette-lite.js"></script>
<datasette-lite csv="https://raw.githubusercontent.com/rfordatascience/tidytuesday/main/data/2019/2019-10-29/nyc_squirrels.csv" path="/data/nyc_squirrels" drop></datasette-lite>
```

The element reads the data URLs you provide, relative to the embedding page. Its runtime dependencies come from the package directory. Files on another origin must allow the request via CORS. To avoid external requests entirely, serve the package, data and any plugin assets from your own site. There is no installation telemetry.

### Use an npm project

Install the package in your project and copy the browser files into your static assets directory.

```sh
npm install datasette-lite@0.1.0-alpha.1
npx datasette-lite copy-assets public/datasette-lite
```

In a browser entry point, `import "datasette-lite"` registers the element. Set `assets` to the public directory containing the copied service worker, Web Worker and Pyodide. This keeps those files in a known location even when a bundler moves the module.

```html
<datasette-lite assets="/datasette-lite/" src="/db/trees.db"></datasette-lite>
```

## Component API

Each element has its own Python worker, data and Datasette session. The element leaves the outer page's query string, fragment and title alone. Set its height using CSS. The default is `36rem`. The shadow parts are `frame`, `loading`, `error`, `notice` and `drop`.

| Attribute | Meaning |
| --- | --- |
| `src` | One or more SQLite database URLs. The database name defaults to the file name without its extension. |
| `csv`, `tsv`, `json` | Import tables into the `data` database. JSON accepts arrays of objects, newline-delimited records, keyed objects and a nested list of records. |
| `path` | Initial Datasette path, including any query and fragment. Change this attribute to navigate after startup. |
| `install` | Space-separated [plugin names, exact versions or wheel URLs](#loading-plugins). Read once at startup. |
| `hide` | Space-separated list of parts to hide. Accepts `header`, `footer` or both. Unknown names are ignored. |
| `css` | Custom stylesheet for the Datasette pages inside this component. |
| `drop` | Allow drops of local SQLite, CSV, TSV and JSON files on Datasette. Omit this boolean attribute to disable drops. |
| `memory` | Include Datasette's in-memory database. This is the default with no data sources. |
| `autoheight` | Resize to fit the document in same-origin mode. Add or remove this attribute to change the height without reloading. |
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

### Loading plugins

```html
<datasette-lite src="demo.db" path="/demo/gardens"
  install="datasette-charts datasette-maplibre"></datasette-lite>
```

Each instance loads its own plugins before Datasette starts. The same string works as `element.options.install` or the `install` option to `DatasetteLite.start()`. Leave it out to run with just the plugins built into the distribution. Changing the attribute after startup leaves the running session alone. The demo offers **Restart demo** to try a different selection with fresh sample data.

The default build serves optional wheels from its own directory and checks their SHA-256 hashes before unpacking them. It has no PyPI installer. Choose from the following versions.

| Plugin | Default | Other available pins |
| --- | --- | --- |
| `datasette-charts` | `0.5a0` | `0.3a0` |
| `datasette-maplibre` | `0.1a0` | |

Use `==` to select an exact version. The following two examples work from the demo directory.

```html
<datasette-lite src="demo.db" install="datasette-charts==0.3a0"></datasette-lite>
<datasette-lite src="demo.db" install="./pyodide/datasette_maplibre-0.1a0-py3-none-any.whl"></datasette-lite>
```

Relative URLs resolve against the embedding page, including when the component runs in a CDN frame. The fixed build accepts the bundled wheel URL or its exact source URL from `manifest.json` and uses the local copy in either case. A matching filename on an unrelated host is insufficient. Repeated names load once. Unsupported plugins, unavailable pins and conflicting versions reject `ready` and emit `datasette-error` on the element. The component ignores `?install=` on the host page.

The optional MapLibre plugin uses local Natural Earth coastlines from the world-atlas data bundled with Charts. It displays your data without fetching street tiles or fonts. In this mode the embedded pages block off-site images, including images specified by popup data.

### Playground builds

For other compatible PyPI plugins and direct wheel URLs, build a Playground on a separate origin. Plugins can execute Python and JavaScript and read data in that environment. Use trusted plugins and public data. Keep untrusted input out of `install`.

```sh
node bin/datasette-lite.js build --playground --output .cache/playground
```

```html
<datasette-lite src="demo.db"
  install="datasette-charts==0.3a0 https://example.org/my_plugin-1.0-py3-none-any.whl"></datasette-lite>
```

This build includes micropip and can fetch dependencies from PyPI and the Pyodide distribution. It accepts HTTP(S) wheel URLs with standard wheel filenames. Encode spaces as `%20`. The wheel host must allow CORS requests from the worker's origin. Append `#sha256=` followed by a 64-digit hexadecimal digest to verify a direct download. A plugin and all its dependencies must work on Pyodide. A page attribute or query string cannot switch the fixed distribution into Playground mode.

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

The ready manifest lists active plugin names in `plugins`, versions in `packages`, and the fixed build's catalog in `optionalPlugins`. Startup SQL, remote metadata, configuration, root access and alternate Datasette revisions are unavailable. Treat deployment paths and application options as trusted publisher input.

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

`build` defaults to `dist/` and the checked-in `build/default.lock.json`. The default build with Datasette 1.0a48 and Pyodide 314.0.8 takes about 17 MiB on disk or 10 MiB with gzip. The output includes `manifest.json` with versions and `datasette-lite.lock.json` with dependency sources and SHA-256 hashes. The builder packs the base packages into one archive and keeps the optional wheels separate. It boots Datasette with network fetching disabled, runs a query, renders a table and reports raw and compressed sizes. `info` describes the package's own `dist/`.

| Build flag | Effect |
| --- | --- |
| `--install REQUIREMENT` | Resolve a plugin from PyPI or include a local wheel. Repeat for more plugins. These plugins are always active. |
| `--playground` | Include the online installer for arbitrary PyPI plugins and wheel URLs. Use a separate output directory and origin. |
| `--datasette VERSION` | Choose a release or provide a reviewed local wheel instead of a version number. |
| `--stable` | Prefer stable releases when resolving. |
| `--update` | Resolve a fresh set of dependencies. |
| `--lock FILE` | Replay a previous build and verify the artifacts. A local plugin wheel can be added if its dependencies are already present. |
| `--output DIR` | Write a dedicated static directory. Use separate directories for different targets. |
| `--refresh` | Update application files in a previous build during development. Reuse its interpreter and dependencies. |
| `--lightweight` | Generate only a host page loading this exact package version from UNPKG. Requires publication and network access. |

The build cache defaults to `.cache/pyodide-VERSION/`. Set `DATASETTE_LITE_CACHE` to change its parent. Keep any local wheels alongside the lock in your build system and restore them to this cache for replay. Missing public wheels require network access.

Review each plugin, including code it loads in the browser. A plugin may depend on an external script, map service, font or API even if its wheel bundles successfully. Test the actual features you need without network access before advertising an offline distribution.

## Publishing a release

Publish a [GitHub Release](https://github.com/simonw/datasette-lite/releases/new) from a commit containing [publish.yml](https://github.com/simonw/datasette-lite/blob/main/.github/workflows/publish.yml). Use a tag like `v1.2.3` or `1.2.3-beta.1`. The workflow uses the tag without the optional `v` for the package version, the CDN URLs and the install command in the published README. The source package keeps `"private": true` to guard against accidental publication. Only the release build removes that flag.

The workflow checks the examples in the installed package, verifies the README in the final tarball and passes that tarball to a separate publishing job. Pushing a tag alone, opening a pull request and merging to main do not publish anything.

GitHub prereleases and versions with a prerelease suffix normally go to the npm `next` tag. Other releases go to `latest`. To make one prerelease the default for `npm install datasette-lite`, set the GitHub Actions repository variable `NPM_LATEST_VERSION` to its exact version without the `v` before publishing the release. Remove the variable afterwards. Once npm and UNPKG serve the new version, try the two-line example from the npm page.

Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for the GitHub repository `simonw/datasette-lite`, workflow filename `publish.yml`, no environment and direct `npm publish` permission. The publishing job uses GitHub OIDC and generates provenance. It needs no npm token secret. A new trust configuration must be used successfully within [48 hours](https://github.blog/changelog/2026-10-02-unvalidated-npm-trusted-publishing-configurations-now-expire/) or it will need to be recreated.

## Tests

Run these commands in `npm/` after `npm ci` and `npm run build`.

```sh
npx playwright install chromium
npm test
```

Run `node --test test/browser.test.mjs` for just the browser component. To exercise another engine install its Playwright binary and use `BROWSER=firefox` or `BROWSER=webkit`. The browser tests use separate local sites for the host and simulated CDN, check self-hosting, plugin resources and streaming, and block requests outside the test servers. The build tests install a packed tarball in a clean project and exercise the browser entry point in an esbuild bundle.
