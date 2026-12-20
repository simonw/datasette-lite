// Public browser API and custom element. Registration lives in datasette-lite.js.
import { registerServiceWorker, releaseSession } from "./sw-bridge.js";

// Replaced with the package version by the build
const VERSION = "__VERSION__";

// Where this module was loaded from. A CDN URL without a version
// (.../datasette-lite/dist/) is pinned to the version of this file, so the
// worker, the wheels and the lock file can never come from a newer release
// than the code that loads them.
function moduleAssets() {
  const url = new URL("./", import.meta.url);
  if (url.hostname === "unpkg.com") {
    url.pathname = url.pathname.replace(/\/datasette-lite\/(?=dist\/)/, `/datasette-lite@${VERSION}/`);
  }
  return url;
}
const ASSETS = moduleAssets();
const NULL_BODY = new Set([101, 204, 205, 304]);

const SOURCE_TYPES = ["database", "csv", "tsv", "json"];
const SOURCE_OPTIONS = ["databases", "csv", "tsv", "json"];
const IMPORT_EXTENSIONS = { csv: "csv", tsv: "tsv", json: "json", ndjson: "json", jsonl: "json" };
const STYLESHEET = "/-/datasette-lite.css";
const words = (value) => (value || "").split(/\s+/).filter(Boolean);

// Resolve relative wheel URLs on the host before crossing into a CDN frame.
export function resolveInstall(value) {
  return words(value).map(spec => {
    if (!/\.whl(?:[?#]|$)/i.test(spec) || !URL.canParse(spec, document.baseURI)) return spec;
    return new URL(spec, document.baseURI).href;
  }).join(" ");
}

function componentCSS({ hide, css }) {
  const hidden = words(hide);
  const rules = [css || ""];
  if (hidden.includes("header")) rules.push("body > .not-footer > header { display: none !important; }");
  if (hidden.includes("footer")) rules.push("body > footer.ft { display: none !important; }");
  return rules.join("\n");
}

function randomSession() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// --- DatasetteLite -----------------------------------------------------------

function checkOptions(options) {
  const allowed = [
    ...SOURCE_OPTIONS, "assets", "serviceWorker", "ui", "path", "drop", "memory", "hide", "css", "install",
  ];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) throw new Error(`Unsupported Datasette Lite option: ${key}`);
  }
  for (const key of ["hide", "css", "install"]) {
    if (options[key] != null && typeof options[key] !== "string") {
      throw new TypeError(`${key} must be a string`);
    }
  }
}

function appPath(path, baseUrl) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new Error("Use a Datasette path starting with a single /");
  }
  const url = new URL(baseUrl.slice(0, -1) + path, location.origin);
  if (url.origin !== location.origin || !url.pathname.startsWith(baseUrl)) {
    throw new Error("Path outside this Datasette instance");
  }
  return url;
}

// Match datasette.utils.tilde_encode, including literal dots, slashes
// and pluses in table names.
export function encodeName(value) {
  return encodeURIComponent(value)
    .replace(/[.!~*'()]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replaceAll("%20", "+").replaceAll("%", "~");
}

// Never publish file contents or temporary object URLs in a sources event.
function describeSource(type, source, result) {
  const description = { type, ...result };
  if (source.shareable && source.url && /^https?:/.test(source.url)) description.url = source.url;
  return description;
}

async function normalizeSource(source, type) {
  if (typeof source === "string") source = { url: source };
  if (source instanceof Blob) source = { file: source };
  const { file, ...rest } = source;
  if (rest.path != null) throw new Error("Local filesystem paths are unavailable in the browser");
  if (file) {
    rest.data = await file.arrayBuffer();
    if (file.name) {
      const key = type === "database" ? "name" : "table";
      rest[key] ||= stem(file.name);
    }
    delete rest.url;
  } else if (rest.url) {
    rest.url = new URL(rest.url, document.baseURI).href;
  }
  return rest;
}

async function normalizeSources(options) {
  const entries = await Promise.all(SOURCE_OPTIONS.map(async (key) => {
    const type = key === "databases" ? "database" : key;
    const list = await Promise.all((options[key] || []).map((source) => normalizeSource(source, type)));
    return [key, list];
  }));
  return Object.fromEntries(entries);
}

export class DatasetteLite extends EventTarget {
  /** Start Datasette and wait until it is ready */
  static async start(options) {
    const datasette = new this(options);
    await datasette.ready;
    return datasette;
  }

  _createWorker() {
    const url = new URL(this.workerScript, this.assets);
    if (url.origin === location.origin) return new Worker(url, { type: "module" });

    // A same-origin blob can import the package's worker from a CDN. Keep
    // the URL until termination as WebKit may only read it asynchronously.
    const source = `import ${JSON.stringify(url.href)};`;
    this._workerBlob = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try {
      return new Worker(this._workerBlob, { type: "module" });
    } catch (error) {
      URL.revokeObjectURL(this._workerBlob);
      throw error;
    }
  }

  get workerScript() {
    return "worker.js";
  }

  constructor(options = {}) {
    super();
    checkOptions(options);
    this.assets = new URL(options.assets || ASSETS, document.baseURI);
    if (!this.assets.pathname.endsWith("/")) this.assets.pathname += "/";
    this.session = randomSession();
    this.ui = !!options.ui;
    this._appearance = { hide: options.hide, css: options.css };
    this.serviceWorker = new URL(options.serviceWorker || new URL("sw.js", this.assets), document.baseURI);
    // Datasette's base_url. With a UI every URL it generates has to stay
    // inside the service worker's scope: the directory its script is in.
    this.baseUrl = this.ui ? `${new URL("./", this.serviceWorker).pathname}app/${this.session}/` : "/";
    this._stylesheetPath = this.ui ? this.baseUrl + STYLESHEET.slice(1) : null;
    this.manifest = null;
    this.sources = [];
    this._pending = new Map();
    this._nextId = 1;
    this._worker = this._createWorker();
    this._worker.onmessage = (event) => {
      const data = event.data;
      if (data.changed) {
        this.dispatchEvent(new CustomEvent("database-changed", { detail: data.changed }));
        return;
      }
      if (data.log) {
        this.dispatchEvent(new CustomEvent("log", { detail: data.log }));
        return;
      }
      const call = this._pending.get(data.id);
      if (!call) return;
      // A response Datasette is sending in pieces - see request() in worker.js
      if (data.start) return call.onStart && call.onStart(data.start);
      if (data.chunk) return call.onChunk && call.onChunk(data.chunk);
      this._pending.delete(data.id);
      if ("error" in data) call.reject(new Error(data.error));
      else call.resolve(data.result);
    };
    this._worker.onerror = (event) => {
      // If the worker dies nothing will ever answer the calls waiting on it
      const reason = event.message || `${this.workerScript} could not be loaded or run`;
      const error = new Error("The Datasette worker failed: " + reason);
      this._failAll(error);
      this.terminate();
      if (this.manifest) this.dispatchEvent(new CustomEvent("error", { detail: error }));
    };
    this.ready = this._start(options);
    // Reported through await datasette.ready, or the element's error screen
    this.ready.catch(() => this.terminate());
  }

  async _start(options) {
    const sources = await normalizeSources(options);
    if (!this._worker) throw new Error("This Datasette has been stopped");
    const start = this._call("start", [{
      baseUrl: this.baseUrl,
      stylesheet: this.ui ? STYLESHEET : null,
      install: resolveInstall(options.install),
      ...sources,
      memory: !!options.memory,
    }]);
    if (this.ui) {
      await Promise.all([registerServiceWorker(this.serviceWorker, this.session, this), start]);
    }
    this.manifest = await start;
    for (const [key, list] of Object.entries(sources)) {
      const type = key === "databases" ? "database" : key;
      this.sources.push(...list.map((source) => describeSource(type, source)));
    }
    return this;
  }

  // Calls a method in the worker. handlers - {onStart, onChunk} - receive a
  // response that is streamed. Returns the call's id as well as its promise,
  // since the id is what "cancel" takes.
  _send(method, args, transfer = [], handlers = {}) {
    const id = this._nextId++;
    const promise = new Promise((resolve, reject) => {
      if (!this._worker) {
        reject(new Error("This Datasette has been stopped"));
        return;
      }
      this._pending.set(id, { resolve, reject, ...handlers });
      try {
        this._worker.postMessage({ id, method, args }, transfer);
      } catch (error) {
        this._pending.delete(id);
        reject(error);
      }
    });
    return { id, promise };
  }

  _call(method, args, transfer) {
    return this._send(method, args, transfer).promise;
  }

  _failAll(error) {
    for (const call of this._pending.values()) call.reject(error);
    this._pending.clear();
  }

  // Answers one request from sw.js - {method, url, headers, body} - on the
  // port it is waiting on. The reply is {status, headers, body}; or, when
  // Datasette sends the response in pieces and sw.js said it can take that,
  // {status, headers, stream: true}, any number of {chunk} and then
  // {done: true} or {error}. sw.js sends {cancel: true} if the page stops
  // reading. Something is always sent: sw.js is waiting for an answer.
  async _relay(request, port, stream) {
    // Datasette links to this session's stylesheet in the document head.
    // Serve it before first paint, keeping the CSS out of HTML and URLs.
    if (new URL(request.url).pathname === this._stylesheetPath) {
      const response = this._stylesheet(request.method);
      const body = await response.arrayBuffer();
      port.postMessage({ status: 200, headers: [...response.headers], body }, [body]);
      return;
    }
    let streaming = false;
    let finished = false;
    let callId = null;
    port.onmessage = (event) => {
      if (event.data && event.data.cancel && !finished && callId !== null) {
        this._call("cancel", [callId]).catch(() => {});
      }
    };
    try {
      await this.ready;
      const { id, promise } = this._send(
        "request",
        [request, !!stream],
        request.body ? [request.body] : [],
        {
          onStart: ({ status, headers }) => {
            streaming = true;
            port.postMessage({ status, headers, stream: true });
          },
          onChunk: (chunk) => port.postMessage({ chunk }, [chunk]),
        },
      );
      callId = id;
      const response = await promise;
      finished = true;
      if (response.streamed) port.postMessage({ done: true });
      else port.postMessage(response, response.body ? [response.body] : []);
    } catch (error) {
      finished = true;
      const message = "Datasette Lite error: " + error.message;
      if (streaming) {
        // The status and headers have already gone: break off the response
        port.postMessage({ error: message });
        return;
      }
      const body = new TextEncoder().encode(message).buffer;
      port.postMessage(
        { status: 500, headers: [["content-type", "text/plain; charset=utf-8"]], body },
        [body],
      );
    }
  }

  _stylesheet(method) {
    return new Response(method === "HEAD" ? null : componentCSS(this._appearance), {
      headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" },
    });
  }

  /** The URL that shows a Datasette path, for an iframe. Needs {ui: true}. */
  appUrl(path = "/") {
    if (!this.ui) throw new Error("appUrl() needs the ui option");
    return appPath(path, this.baseUrl).href;
  }

  /**
   * fetch() against Datasette, without the network or the service worker:
   * datasette.fetch("/fixtures/facetable.json?_size=5")
   */
  async fetch(path, init = {}) {
    init.signal?.throwIfAborted();
    await this.ready;
    const url = appPath(path, this.baseUrl);
    const request = new Request(url, init);
    if (url.pathname === this._stylesheetPath) return this._stylesheet(request.method);
    const hasBody = !["GET", "HEAD"].includes(request.method);
    const body = hasBody ? await request.arrayBuffer() : null;
    request.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      // Set if Datasette sends the response in pieces: the Response is then
      // returned as soon as it starts, with a body that can be read as it
      // arrives - server-sent events, a streaming CSV export
      let controller = null;
      let cancelled = false;
      const { id, promise } = this._send(
        "request",
        [{ method: request.method, url: request.url, headers: [...request.headers.entries()], body }, true],
        body ? [body] : [],
        {
          onStart: ({ status, headers }) => {
            if (cancelled) return;
            const stream = new ReadableStream({
              start: (streamController) => {
                controller = streamController;
              },
              // The caller stopped reading: tell Datasette the client has gone
              cancel: () => {
                cancelled = true;
                this._call("cancel", [id]).catch(() => {});
              },
            });
            resolve(new Response(stream, { status, headers }));
          },
          onChunk: (chunk) => cancelled || controller.enqueue(new Uint8Array(chunk)),
        },
      );
      const abort = () => {
        cancelled = true;
        this._call("cancel", [id]).catch(() => {});
        if (controller) controller.error(request.signal.reason);
        else reject(request.signal.reason);
      };
      request.signal.addEventListener("abort", abort, { once: true });
      promise.then((response) => {
        if (cancelled) return;
        if (response.streamed) {
          if (!cancelled) controller.close();
        } else {
          resolve(new Response(NULL_BODY.has(response.status) ? null : response.body, {
            status: response.status,
            headers: response.headers,
          }));
        }
      }, (error) => {
        if (!controller) reject(error);
        else if (!cancelled) controller.error(error);
      }).finally(() => request.signal.removeEventListener("abort", abort));
    });
  }

  /** Run SQL, returning a list of objects. options: {database, params} */
  async query(sql, { database, params = {} } = {}) {
    await this.ready;
    if (!database) {
      const body = await (await this.fetch("/-/databases.json")).json();
      const databases = Array.isArray(body) ? body : body.databases || [];
      const first = databases.find((db) => !db.name.startsWith("_")) || databases[0];
      if (!first) throw new Error("There are no databases to query");
      database = first.name;
    }
    const query = new URLSearchParams({ sql, _shape: "array", ...params });
    const route = this.manifest?.datasette?.startsWith("0.")
      ? `/${encodeURIComponent(database)}.json`
      : `/${encodeName(database)}/-/query.json`;
    const response = await this.fetch(`${route}?${query}`);
    const body = await response.json();
    if (!response.ok) throw new Error((body && body.error) || `HTTP ${response.status}`);
    return body;
  }

  async add(item) {
    await this.ready;
    if (!SOURCE_TYPES.includes(item.type)) throw new Error("Unsupported data format: " + item.type);
    const source = await normalizeSource(item, item.type);
    const result = await this._call("add", [source]);
    this.sources.push(describeSource(item.type, source, result));
    this.dispatchEvent(new CustomEvent("sources-changed", { detail: { sources: structuredClone(this.sources) } }));
    return result;
  }

  async addFile(file, options = {}) {
    const extension = file.name.split(".").pop().toLowerCase();
    const magic = await file.slice(0, 16).text();
    const type = options.type || (magic === "SQLite format 3\0" ? "database" : IMPORT_EXTENSIONS[extension]);
    if (!SOURCE_TYPES.includes(type)) throw new Error("Cannot determine the file format for " + file.name);
    return this.add({ ...options, file, type });
  }

  async readDatabase(name) {
    await this.ready;
    return new Uint8Array(await this._call("readDatabase", [name]));
  }

  /** Stop the worker and free its memory */
  terminate() {
    releaseSession(this.session);
    if (this._worker) this._worker.terminate();
    if (this._workerBlob) URL.revokeObjectURL(this._workerBlob);
    this._workerBlob = null;
    this._worker = null;
    this._failAll(new Error("This Datasette has been stopped"));
  }
}

// --- Datasette in a frame on another origin ------------------------------------
//
// A service worker can only be registered by a page on its own origin. When
// the package is on a CDN that serves HTML and allows the frame to run, the
// element can still show Datasette with no files on the host site at all: it
// embeds the package's frame.html, which is on the CDN's origin and so can
// register the CDN's copy of sw.js, and talks to it with postMessage.

const FRAME_TIMEOUT_MS = 20000;

// The frame's worker is on the CDN's origin, where the host site's files
// would need CORS headers. So the host page reads them and sends the bytes.
async function frameSource(item, type, signal) {
  const source = await normalizeSource(item, type);
  if (source.url) {
    if (source.data == null && source.text == null) {
      const response = await fetch(source.url, { signal });
      if (!response.ok) throw new Error(`Could not load data: HTTP ${response.status}`);
      source.data = await response.arrayBuffer();
    }
    const key = type === "database" ? "name" : "table";
    if (/^https?:/.test(source.url)) source[key] ||= stem(decodeURIComponent(new URL(source.url).pathname));
    delete source.url;
  }
  return source;
}

class FramedDatasette extends EventTarget {
  constructor(frame, assets, options) {
    super();
    this.assets = assets;
    this.manifest = null;
    this._frame = frame;
    this._pending = new Map();
    this._nextId = 1;
    this._port = null;
    this._life = new AbortController();
    this.ready = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });
    this.ready.catch(() => this.terminate());
    this._onMessage = (event) => {
      if (
        this._port || event.source !== frame.contentWindow || event.origin != assets.origin ||
        !event.data || event.data.type != "datasette-lite-frame-hello"
      ) {
        return;
      }
      window.removeEventListener("message", this._onMessage);
      clearTimeout(this._timer);
      this._connect(options).catch((error) => this._rejectReady(error));
    };
    window.addEventListener("message", this._onMessage);
    this._timer = setTimeout(() => {
      this._rejectReady(new Error(
        "The embedded Datasette frame could not start. Try self-hosting the package or " +
        "setting the service-worker attribute to a local service worker script.",
      ));
    }, FRAME_TIMEOUT_MS);
    frame.referrerPolicy = "no-referrer";
    frame.src = new URL("frame.html", assets).href;
  }

  async _connect(options) {
    const channel = new MessageChannel();
    this._port = channel.port1;
    this._port.onmessage = (event) => {
      const data = event.data;
      if (data.event == "ready") {
        this.manifest = data.detail;
        this._resolveReady(this);
      } else if (data.event == "error") {
        const error = new Error(data.detail);
        if (this.manifest) this.dispatchEvent(new CustomEvent("error", { detail: error }));
        else this._rejectReady(new Error(error.message + " Try self-hosting the package on your site."));
      } else if (data.event) {
        this.dispatchEvent(new CustomEvent(data.event, { detail: data.detail }));
      } else {
        const call = this._pending.get(data.id);
        this._pending.delete(data.id);
        if (!call) return;
        if ("error" in data) call.reject(new Error(data.error));
        else call.resolve(data.result);
      }
    };
    const { path, drop, memory, hide, css } = options;
    const start = { path, drop, memory, hide, css, install: resolveInstall(options.install) };
    await Promise.all(SOURCE_OPTIONS.map(async (kind) => {
      const type = kind === "databases" ? "database" : kind;
      start[kind] = await Promise.all((options[kind] || []).map((item) => frameSource(item, type, this._life.signal)));
    }));
    this._life.signal.throwIfAborted();
    this._frame.contentWindow.postMessage(
      { type: "datasette-lite-frame-start", options: start },
      this.assets.origin,
      [channel.port2],
    );
    this.dispatchEvent(new Event("connected"));
  }

  async _call(method, args, signal) {
    await this.ready;
    this._life.signal.throwIfAborted();
    signal?.throwIfAborted();
    const id = this._nextId++;
    const abort = () => {
      this._port.postMessage({ cancel: id });
      this._pending.get(id)?.reject(signal.reason);
    };
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      signal?.addEventListener("abort", abort, { once: true });
      this._port.postMessage({ id, method, args });
    }).finally(() => {
      this._pending.delete(id);
      signal?.removeEventListener("abort", abort);
    });
  }

  async fetch(path, init = {}) {
    const request = new Request(appPath(path, "/"), init);
    const hasBody = !["GET", "HEAD"].includes(request.method);
    const response = await this._call("fetch", [path, {
      method: request.method,
      headers: [...request.headers.entries()],
      body: hasBody ? await request.arrayBuffer() : null,
    }], request.signal);
    return new Response(NULL_BODY.has(response.status) ? null : response.body, {
      status: response.status,
      headers: response.headers,
    });
  }

  query(sql, options) {
    return this._call("query", [sql, options]);
  }

  async add(item) {
    if (!SOURCE_TYPES.includes(item.type)) throw new Error("Unsupported data format: " + item.type);
    return this._call("add", [await frameSource(item, item.type, this._life.signal)]);
  }

  async addFile(file, options = {}) {
    return this._call("addFile", [{ name: file.name, data: await file.arrayBuffer() }, options]);
  }

  async readDatabase(name) {
    return new Uint8Array(await this._call("readDatabase", [name]));
  }

  navigate(path, options) {
    return this._call("navigate", [path, options]);
  }

  terminate() {
    if (this._life.signal.aborted) return;
    this._life.abort();
    clearTimeout(this._timer);
    window.removeEventListener("message", this._onMessage);
    if (this._port) this._port.close();
    this._frame.src = "about:blank";
    const error = new Error("This Datasette has been stopped");
    this._rejectReady(error);
    for (const call of this._pending.values()) call.reject(error);
    this._pending.clear();
  }
}

function stem(name) {
  return name.split("/").pop().replace(/\.[^.]*$/, "") || "data";
}

function contentDispositionFilename(response) {
  const header = response.headers.get("content-disposition") || "";
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim());
    } catch (e) {
      // Fall through to the plain filename
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header);
  return plain ? (plain[1] || plain[2] || "").trim() : "";
}

// Save an app URL as a file. name is the link's download attribute, which
// can be empty: the name then comes from the response, or else from the URL.
export async function downloadWithFetch(href, name, fetchFn = fetch) {
  const response = await fetchFn(href);
  if (!response.ok) throw new Error("HTTP " + response.status + " " + (await response.text()).slice(0, 200));
  const filename = name || contentDispositionFilename(response) ||
    decodeURIComponent(new URL(href).pathname.split("/").pop()) || "download";
  const blob = await response.blob();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Not straight away: the download reads the blob after the click returns
  setTimeout(() => URL.revokeObjectURL(link.href), 60 * 1000);
}

// --- <datasette-lite> --------------------------------------------------------

const STYLE = `
:host {
  display: block;
  position: relative;
  box-sizing: border-box;
  height: 36rem;
  overflow: hidden;
  border: 1px solid #d8e6f5;
  background-color: #F8FAFB;
  color: #111A35;
  font-family: "Helvetica Neue", sans-serif;
  font-size: 1rem;
  line-height: 1.5;
}
:host([hidden]) { display: none; }
iframe {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
}
[hidden] { display: none !important; }
/* The loading screen borrows Datasette's own header and colours, so the
   page that replaces it looks like the same page filling in */
.header {
  box-sizing: border-box;
  min-height: 2.6rem;
  padding: 0.6rem 1rem 0.5rem 1rem;
  background: #276890 linear-gradient(180deg, rgba(96,144,173,1) 0%, rgba(39,104,144,1) 50%);
  color: rgba(255,255,244,0.9);
}
.body { padding: 0 1rem 1rem 1rem; }
h2 { margin: 1rem 0 0.75rem 0; font-size: 1.5rem; line-height: 1.2; }
ol {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 14rem;
  overflow-y: auto;
  font-size: 0.9rem;
}
li {
  position: relative;
  padding: 0.15rem 0 0.15rem 1.6rem;
  color: #5c6b7a;
  overflow-wrap: anywhere;
}
/* Finished steps get a tick, the step in progress a spinner */
li::before {
  content: "";
  position: absolute;
  left: 0.2rem;
  top: 0.45rem;
  width: 0.35rem;
  height: 0.65rem;
  border: solid #54AC8E;
  border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
li:last-child { color: #111A35; font-weight: 600; }
li:last-child::before {
  left: 0;
  top: 0.4rem;
  width: 0.7rem;
  height: 0.7rem;
  border: 2px solid #c5d6e2;
  border-top-color: #276890;
  border-radius: 50%;
  transform: none;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  li:last-child::before { animation-duration: 4s; }
}
.note { margin: 1.25rem 0 0 0; font-size: 0.85rem; color: #5c6b7a; }
.error { margin-top: 1rem; padding: 1rem; background-color: rgba(208,2,27,0.3); }
.error h2 { margin: 0 0 0.5rem 0; font-size: 1.25rem; }
.error p { margin: 0; overflow-wrap: anywhere; }
.error details { margin-top: 0.75rem; font-size: 0.85rem; }
.error pre { margin: 0.5rem 0 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.notice {
  position: absolute;
  inset: auto 0 0;
  padding: 0.5rem 1rem;
  background: #ffe3e5;
  color: #622;
  overflow-wrap: anywhere;
}
.drop {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 3px dashed #276890;
  background: rgba(248,250,251,0.92);
  color: #276890;
  font-size: 1.25rem;
  font-weight: 600;
  pointer-events: none;
}
`;

const TEMPLATE = `
<style>${STYLE}</style>
<div class="loading" part="loading">
  <div class="header">Datasette</div>
  <div class="body">
    <h2>Loading Datasette</h2>
    <ol role="log" aria-label="Startup progress"></ol>
    <p class="note">Datasette is starting up inside your browser, using Python compiled to WebAssembly.</p>
  </div>
</div>
<div class="body failed" part="error" hidden></div>
<iframe part="frame" title="Datasette" hidden></iframe>
<div class="notice" part="notice" role="alert" hidden></div>
<div class="drop" part="drop" hidden>Drop to load into Datasette</div>
`;

export class DatasetteLiteElement extends HTMLElement {
  static observedAttributes = ["path", "hide", "css", "autoheight"];

  constructor() {
    super();
    this.attachShadow({ mode: "open" }).innerHTML = TEMPLATE;
    this._frame = this.shadowRoot.querySelector("iframe");
    this._life = null;
    this._path = null;
    this._styleRevision = 0;
    /** The DatasetteLite instance, once the element is connected */
    this.datasette = null;
    /** Set before the element is connected to use these instead of its attributes */
    this.options ??= null;
    /** "local", or "frame" when Datasette runs in the package's frame.html on a CDN */
    this.mode = null;
    this._frame.addEventListener("load", () => this._onFrameLoad());
    this.addEventListener("dragover", (event) => this._onDragOver(event));
    this.addEventListener("dragleave", () => this._showDrop(false));
    this.addEventListener("drop", (event) => this._onDrop(event));
  }

  connectedCallback() {
    if (this._life) {
      // A remove/insert pair in a single task can recreate the iframe while
      // the page's worker stays alive. Restore its last visible route.
      if (this.mode === "local" && this.path) this.navigate(this.path, { replace: true });
      return;
    }
    this._life = new AbortController();
    const { signal } = this._life;
    this.shadowRoot.querySelector(".failed").hidden = true;
    this.shadowRoot.querySelector(".notice").hidden = true;
    this.shadowRoot.querySelector("ol").replaceChildren();
    this.shadowRoot.querySelector(".loading").hidden = false;
    this._frame.hidden = true;
    this.ready = this._open(signal);
    this.ready.catch((error) => {
      if (signal.aborted) return;
      this._showError(error.message);
      this._emit("error", error);
    });
  }

  // moveBefore() preserves the iframe, so there's no need to reload it.
  connectedMoveCallback() {}

  disconnectedCallback() {
    queueMicrotask(() => {
      if (!this.isConnected) this.terminate();
    });
  }

  terminate() {
    this._life?.abort();
    this._life = null;
    this._stopAutoHeight();
    this.datasette?.terminate();
    this.datasette = null;
    this._path = null;
    this.mode = null;
    this._frame.hidden = true;
    this._frame.removeAttribute("src");
  }

  async _open(signal) {
    const options = this.options ?? this._options();
    checkOptions(options);
    this._drop = !!options.drop;
    const assets = new URL(options.assets || ASSETS, document.baseURI);
    if (!assets.pathname.endsWith("/")) assets.pathname += "/";
    const path = options.path || "/";
    appPath(path, "/");
    const loading = this.shadowRoot.querySelector(".loading");
    const reveal = () => {
      this._frame.hidden = false;
      loading.hidden = true;
    };

    // A service worker can only be registered by a page on its own origin.
    // If loaded from UNPKG, embed the frame served next to the worker there.
    this.mode = assets.origin === location.origin || options.serviceWorker ? "local" : "frame";
    if (this.mode === "frame") {
      this.datasette = new FramedDatasette(this._frame, assets, options);
      this.datasette.addEventListener("connected", reveal, { signal });
      this.datasette.addEventListener("navigate", (event) => this._navigated(event.detail), { signal });
    } else {
      this.datasette = new DatasetteLite({ ...options, ui: true });
    }
    this.datasette.addEventListener("log", (event) => this._log(event.detail), { signal });
    this.datasette.addEventListener("error", (event) => {
      this._showError(event.detail.message);
      this._emit("error", event.detail);
    }, { signal });
    for (const name of ["database-changed", "sources-changed"]) {
      this.datasette.addEventListener(name, (event) => this._emit(name, event.detail), { signal });
    }
    await this.datasette.ready;
    signal.throwIfAborted();
    if (this.mode === "local") {
      reveal();
      this.navigate(path, { replace: true });
    }
    this._emit("ready", this.datasette.manifest);
    return this;
  }

  attributeChangedCallback(name, oldValue, value) {
    if (value === oldValue || !this.datasette) return;
    if (name === "autoheight") {
      if (this.mode === "local") {
        this._stopAutoHeight();
        this._startAutoHeight();
      }
    } else if (name === "hide" || name === "css") {
      if (this.mode === "frame") {
        this.datasette._call("appearance", [name, value]).catch(error => {
          if (this.datasette) this._emit("error", error);
        });
        return;
      }
      this.datasette._appearance[name] = value;
      // Refresh only the stylesheet. Keep the active page, filters and worker.
      const url = this.datasette.appUrl(STYLESHEET);
      const doc = this._frame.contentDocument;
      const link = doc && Array.from(doc.querySelectorAll('link[rel="stylesheet"]'))
        .find(link => link.href.split("?")[0] === url);
      if (link) link.href = url + "?" + ++this._styleRevision;
    } else if (name === "path" && value) {
      this.ready.then(() => {
        if (value === this.getAttribute("path") && value !== this.path) this.navigate(value);
      }).catch(() => {});
    }
  }

  // The worker enforces the plugin policy of the deployed build.
  _options() {
    for (const name of ["sql", "metadata", "settings", "config", "ref", "root", "sqlite"]) {
      if (this.hasAttribute(name)) throw new Error("Unsupported Datasette Lite attribute: " + name);
    }
    const options = {
      databases: words(this.getAttribute("src")),
      csv: words(this.getAttribute("csv")),
      tsv: words(this.getAttribute("tsv")),
      json: words(this.getAttribute("json")),
      memory: this.hasAttribute("memory"),
      drop: this.hasAttribute("drop"),
      assets: this.getAttribute("assets") || undefined,
      serviceWorker: this.getAttribute("service-worker") || undefined,
      path: this.getAttribute("path"),
      install: this.getAttribute("install"),
      hide: this.getAttribute("hide"),
      css: this.getAttribute("css"),
    };
    for (const script of this.querySelectorAll(":scope > script")) {
      const type = script.type.toLowerCase();
      if (type === "application/sql" || ["metadata", "config", "settings"].some((k) => k in script.dataset)) {
        throw new Error("Only inline CSV, TSV and JSON data are supported");
      }
      const inline = { text: script.textContent.trim() };
      if (script.dataset.table) inline.table = script.dataset.table;
      if (script.dataset.database) inline.database = script.dataset.database;
      if (type === "text/csv") options.csv.push(inline);
      if (type === "text/tab-separated-values") options.tsv.push(inline);
      if (type === "application/json") options.json.push(inline);
    }
    return options;
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent("datasette-" + name, { detail }));
  }

  async _invoke(method, ...args) {
    await this.ready;
    try {
      if (!this.datasette) throw new Error("This Datasette has been stopped");
      return await this.datasette[method](...args);
    } catch (error) {
      if (error.name !== "AbortError" && this.datasette) this._emit("error", error);
      throw error;
    }
  }

  get path() {
    return this._path;
  }

  navigate(path, { replace = false } = {}) {
    if (this.mode === "frame") {
      return this._invoke("navigate", path, { replace });
    }
    const url = this.datasette.appUrl(path);
    if (replace && this._frame.contentWindow) {
      this._frame.contentWindow.location.replace(url);
    } else {
      this._frame.src = url;
    }
  }

  fetch(path, init) {
    return this._invoke("fetch", path, init);
  }

  query(sql, options) {
    return this._invoke("query", sql, options);
  }

  add(item) {
    return this._invoke("add", item);
  }

  async addFile(file, options) {
    const added = await this._invoke("addFile", file, options);
    await this.navigate("/" + [added.database, added.table].filter(Boolean).map(encodeName).join("/"));
    return added;
  }

  readDatabase(name) {
    return this._invoke("readDatabase", name);
  }

  _log(line) {
    const steps = this.shadowRoot.querySelector("ol");
    const step = document.createElement("li");
    step.textContent = line;
    steps.appendChild(step);
    steps.scrollTop = steps.scrollHeight;
    this._emit("log", line);
  }

  _showError(message) {
    const lines = message.trim().split("\n");
    const box = this.shadowRoot.querySelector(".failed");
    box.innerHTML = '<div class="error" role="alert"><h2>Error</h2><p></p></div>';
    box.querySelector("p").textContent = lines[lines.length - 1];
    if (lines.length > 1) {
      const details = document.createElement("details");
      details.innerHTML = "<summary>Details</summary><pre></pre>";
      details.querySelector("pre").textContent = message;
      box.firstChild.appendChild(details);
    }
    const retry = document.createElement("button");
    retry.textContent = "Retry";
    retry.addEventListener("click", () => {
      this.terminate();
      this.connectedCallback();
    });
    box.appendChild(retry);
    box.hidden = false;
    this._frame.hidden = true;
    this.shadowRoot.querySelector(".loading").hidden = true;
  }

  _onFrameLoad() {
    if (this.mode !== "local" || !this.datasette) return;
    this._stopAutoHeight();
    const win = this._frame.contentWindow;
    const doc = this._frame.contentDocument;
    if (!doc || doc.URL === "about:blank") return;
    const root = this.datasette.baseUrl;
    const url = new URL(doc.URL);
    if (!url.pathname.startsWith(root)) {
      // Hardcoded root-relative paths sometimes originate from plugin JS.
      if (url.pathname.startsWith("/-/")) {
        this.navigate(url.pathname + url.search + url.hash, { replace: true });
      }
      return;
    }
    if (doc.contentType === "text/html" && doc.body) {
      this._startAutoHeight();
      this._enhance(doc);
    }

    // A plugin can change the fragment or use the History API without
    // triggering a load event. Only observe the inner window.
    const report = () => {
      const { pathname, search, hash } = win.location;
      if (pathname.startsWith(root)) {
        this._navigated({ path: pathname.slice(root.length - 1) + search + hash, title: doc.title });
      }
    };
    for (const method of ["pushState", "replaceState"]) {
      const original = win.history[method];
      win.history[method] = function (...args) {
        const result = original.apply(this, args);
        report();
        return result;
      };
    }
    win.addEventListener("hashchange", report);
    win.addEventListener("popstate", report);
    report();
  }

  _navigated(detail) {
    if (this._path === detail.path) return;
    this._path = detail.path;
    this._emit("navigate", detail);
  }

  _notice(message) {
    const box = this.shadowRoot.querySelector(".notice");
    box.textContent = message;
    box.hidden = !message;
  }

  _enhance(doc) {
    doc.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const link = event.target.closest?.("a[href]");
      if (!link) return;
      let url;
      try {
        url = new URL(link.href);
      } catch {
        return;
      }
      if (!/^https?:$/.test(url.protocol)) return;
      if (url.origin === location.origin && url.pathname.startsWith(this.datasette.baseUrl)) {
        if (link.hasAttribute("download")) {
          // Download links bypass service workers. Read directly via ASGI.
          event.preventDefault();
          const path = url.pathname.slice(this.datasette.baseUrl.length - 1) + url.search;
          downloadWithFetch(url.href, link.download, () => this.fetch(path)).catch((e) => this._notice(e.message));
        }
        return;
      }
      if (link.target && link.target.toLowerCase() !== "_self") return;
      event.preventDefault();
      if (url.origin === location.origin && url.pathname.startsWith("/-/")) {
        this.navigate(url.pathname + url.search + url.hash);
      } else {
        window.open(url.href, "_blank", "noopener,noreferrer");
      }
    });
    doc.addEventListener("dragover", (event) => this._onDragOver(event));
    doc.addEventListener("dragleave", () => this._showDrop(false));
    doc.addEventListener("drop", (event) => this._onDrop(event));
  }

  _stopAutoHeight() {
    if (!this._resize) return;
    this._resize.disconnect();
    this._resize = null;
    this.style.height = this._previousHeight;
  }

  _startAutoHeight() {
    if (!this.hasAttribute("autoheight") || this._frame.hidden) return;
    const doc = this._frame.contentDocument;
    if (!doc?.body || doc.URL === "about:blank" || doc.contentType !== "text/html") return;
    this._previousHeight = this.style.height;
    const resize = () => {
      // scrollHeight is at least the viewport height, so it can't shrink
      // the frame on a shorter page. Measure the document's own box.
      const height = Math.max(Math.ceil(doc.documentElement.getBoundingClientRect().height), doc.body.scrollHeight);
      const bordersAndPadding = this.offsetHeight - this._frame.offsetHeight;
      this.style.height = height + bordersAndPadding + "px";
    };
    this._resize = new ResizeObserver(resize);
    this._resize.observe(doc.documentElement);
    resize();
  }

  _showDrop(show) {
    this.shadowRoot.querySelector(".drop").hidden = !show;
  }

  _onDragOver(event) {
    if (!this._drop || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    this._showDrop(true);
  }

  async _onDrop(event) {
    if (!event.dataTransfer?.files.length) return;
    const files = Array.from(event.dataTransfer.files);
    if (!this._drop) return;
    event.preventDefault();
    this._showDrop(false);
    this._notice("");
    const failures = [];
    for (const file of files) {
      try {
        await this.addFile(file);
      } catch (error) {
        failures.push(file.name + ": " + error.message);
      }
    }
    if (failures.length) this._notice(failures.join(" · "));
  }
}
