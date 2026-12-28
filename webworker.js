// webworker.js - runs Pyodide + Datasette in a dedicated Web Worker.
//
// The shell page (index.html) owns this worker. Once Datasette has started, the
// shell forwards every request that the service worker (sw.js) intercepts under
// the app prefix to this worker, which answers it by calling Datasette's ASGI
// application directly - links, form submissions (GET and POST), fetch() calls
// made by Datasette's own JavaScript and by plugins, static assets, downloads.
//
// Python source lives in String.raw blocks so the pure-Python unit tests can
// extract and exercise the exact code that runs in the browser. Constraint:
// those blocks must contain no backticks and no "${".

const PYODIDE_VERSION = "314.0.8";
const PYODIDE_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
// ?sqlite=3.54.1 swaps the SQLite built into Pyodide for that version, using
// a pysqlite3 wheel built by https://github.com/datasette/pysqlite3-wasm-wheels
// wheels.json at this URL lists the wheels, with paths relative to it.
const SQLITE_WHEELS_URL = "https://datasette.github.io/pysqlite3-wasm-wheels/";
// The wheel tags for PYODIDE_VERSION. A wheel works on any Pyodide release
// that has these tags, not only the one it was built against.
const PYODIDE_PYTHON_TAG = "cp314";
const PYODIDE_PLATFORM_TAG = "pyemscripten_2026_0_wasm32";
// ?ref=main (or any other branch, tag or commit) runs Datasette from a zip of
// its source on GitHub, and ?install=owner/repo does the same for a plugin.
// GitHub does not serve those zips with CORS headers, so they are fetched
// through this proxy, which adds them:
// https://<proxy>/<owner>/<repo>/<ref>
const GITHUB_ZIP_PROXY = "https://github-zip-cors-proxy.simonw.workers.dev";
const DATASETTE_REPO = "simonw/datasette";
// This file is a module worker - shell.js starts it with {type: "module"} -
// because Pyodide no longer runs in classic workers. Pyodide itself is
// imported in startDatasette() rather than here: a top-level await would
// delay self.onmessage being set until after the shell's "startup" message
// had arrived, and the message would be lost.

// --- Startup progress ----------------------------------------------------------
//
// Starting up is a number of steps, several of which are in progress at the
// same time: files download while Pyodide loads and packages are installed.
// The shell shows each step on the loading screen, with a spinner until it is
// told the step is done. A step is {id, label}; later messages with the same
// id change its label, report the bytes downloaded so far, or finish it.

let stepCount = 0;

function startStep(label, id) {
  id = id || `step-${++stepCount}`;
  console.log({step: label});
  self.postMessage({type: 'step', id, label});
  return id;
}

function updateStep(id, changes) {
  self.postMessage({type: 'step', id, ...changes});
}

function finishStep(id, changes) {
  self.postMessage({type: 'step', id, done: true, ...changes});
}

// The startup Python calls these with "from js import startStep". A function
// declared in a module is not a global, so make them global.
self.startStep = (label) => startStep(label);
self.finishStep = (id) => finishStep(id);
self.renameStep = (id, label) => updateStep(id, {label});

// --- Downloads -----------------------------------------------------------------
//
// Files are downloaded here, with fetch(), rather than by Python - so that
// every file named in the page's URL can start downloading the moment the
// worker starts, before there is a Python to ask for it. Python collects each
// one with download() when it gets to the point of needing it, by which time
// it has usually arrived.

// URL -> Promise of the download, for those nothing has collected yet
const downloads = new Map();

// Resolves to {ok, status, bytes}: bytes is a Uint8Array, missing if the
// server answered with an error status. Rejects if there was no answer.
async function fetchFile(url) {
  const step = startStep("Downloading " + url);
  const fileUrl = isAtUri(url) ? await dbshareFileUrl(url) : url;
  let response;
  try {
    response = await fetch(fileUrl);
  } catch (error) {
    throw new Error(`Could not load ${url}: ${(error && error.message) || error}`);
  }
  if (!response.ok) {
    return {ok: false, status: response.status};
  }
  // Read in pieces, to show how much has arrived so far
  const chunks = [];
  let received = 0;
  let reported = 0;
  // A response with nothing in it - a 204, say - has no body to read
  const reader = response.body && response.body.getReader();
  for (;;) {
    const {done, value} = reader ? await reader.read() : {done: true};
    if (done) {
      break;
    }
    chunks.push(value);
    received += value.length;
    const now = performance.now();
    if (now - reported > 100) {
      reported = now;
      updateStep(step, {bytes: received});
    }
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  finishStep(step, {bytes: received});
  return {ok: true, status: response.status, bytes};
}

// JS-BEGIN dbshare
// ?url=at://<did or handle>/town.dbshare.database/<rkey> is a database shared
// on https://dbshare.town - a record in its owner's atproto repository, which
// refers to a SQLite file by the hash of its content. That hash, and so the
// file's own URL, changes each time the owner uploads a new version. The at://
// URI does not, so the record is looked up each time the file is downloaded.
const DBSHARE_COLLECTION = "town.dbshare.database";

function isAtUri(url) {
  return url.startsWith("at://");
}

function parseDbshareUri(uri) {
  const [authority, collection, rkey, ...rest] = uri.slice("at://".length).split("/");
  if (!authority || collection !== DBSHARE_COLLECTION || !rkey || rest.length) {
    throw new Error(
      `${uri} is not a dbshare.town database: ` +
      `expected at://<did or handle>/${DBSHARE_COLLECTION}/<rkey>`
    );
  }
  return {authority, rkey};
}

// The current URL of the SQLite file for a database on dbshare.town
async function dbshareFileUrl(uri) {
  const {authority, rkey} = parseDbshareUri(uri);

  async function getJson(url) {
    let response;
    try {
      // Never a stale record: it would name a file that has been deleted
      response = await fetch(url, {cache: "no-cache"});
    } catch (error) {
      throw new Error(`Could not look up ${uri}: ${url}: ${(error && error.message) || error}`);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(
        `Could not look up ${uri}: HTTP ${response.status} ${data.message || response.statusText}`
      );
    }
    return data;
  }

  // Handle -> DID -> the server (PDS) with the owner's repository
  let did = authority;
  if (!did.startsWith("did:")) {
    ({did} = await getJson(
      "https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?" +
      new URLSearchParams({handle: authority})
    ));
  }
  let didDocumentUrl;
  if (did.startsWith("did:plc:")) {
    didDocumentUrl = "https://plc.directory/" + did;
  } else if (did.startsWith("did:web:")) {
    const host = decodeURIComponent(did.slice("did:web:".length));
    didDocumentUrl = `https://${host}/.well-known/did.json`;
  } else {
    throw new Error(`Could not look up ${uri}: ${did} is not a did:plc or did:web`);
  }
  const didDocument = await getJson(didDocumentUrl);
  const pds = (didDocument.service || []).find(({id}) => id.endsWith("#atproto_pds"));
  if (!pds) {
    throw new Error(`Could not look up ${uri}: ${did} has no PDS`);
  }

  const xrpc = (method, params) =>
    new URL(`/xrpc/${method}?` + new URLSearchParams(params), pds.serviceEndpoint).href;
  const {value} = await getJson(
    xrpc("com.atproto.repo.getRecord", {repo: did, collection: DBSHARE_COLLECTION, rkey})
  );
  // Other types of content, and formats other than SQLite, may be added
  const {file, format} = value.content || {};
  if (!file || !file.ref || format !== "sqlite") {
    throw new Error(`${uri} is not a SQLite database` + (format ? `: its format is ${format}` : ""));
  }
  return xrpc("com.atproto.sync.getBlob", {did, cid: file.ref.$link});
}
// JS-END dbshare

// Start downloading a file that download() will be called for later
function prefetch(url) {
  if (url && !downloads.has(url)) {
    const started = fetchFile(url);
    // A failure is reported when the file is collected. Until then it must
    // not count as an unhandled rejection.
    started.catch(() => {});
    downloads.set(url, started);
  }
}

// The download of a file: the one prefetch() started, or a new one. Each
// download is handed out once, so the file can be freed once it has been used.
function download(url) {
  const started = downloads.get(url);
  if (started) {
    downloads.delete(url);
    return started;
  }
  return fetchFile(url);
}
self.download = download;

// A file name without its extension, as Python's Path(name).stem - which is
// how Datasette names a database: "chinook.sqlite" is the database "chinook"
function stem(fileName) {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 && dot < fileName.length - 1 ? fileName.slice(0, dot) : fileName;
}

// Is this ?ref= a release to install from PyPI - 0.64.2, 1.0a11, 1.0rc1?
// A short commit SHA made only of digits looks like one too: use the full
// SHA for those.
function isVersionNumber(ref) {
  return /^\d+(\.\d+)*((a|b|rc)\d+)?(\.?(post|dev)\d+)*$/.test(ref);
}

// JS-BEGIN install
// Is this ?ref= something GitHub could have a branch, tag or commit for?
// Mirrors what the zip proxy accepts.
function isGitRef(ref) {
  return /^[A-Za-z0-9._\/-]{1,200}$/.test(ref) &&
    ref.split("/").every(part => part !== "" && !part.startsWith("."));
}

// ?install=simonw/datasette-cluster-map and
// ?install=https://github.com/simonw/datasette-cluster-map both name a GitHub
// repository, to run a plugin from the source in it rather than from a
// release on PyPI. Either can end in @ref for a branch, tag or commit other
// than the default branch, and the URLs of GitHub's own pages for those -
// /tree/<branch or tag>, /commit/<sha>, /pull/<number> - work too.
//
// Returns {repo: "owner/repo", ref} - ref is null for the default branch -
// or null for anything else: a package name, a requirement such as
// datasette-leaflet>=0.3 or the URL of a wheel. None of those can be
// mistaken for a repository - a package name has no / in it.
function githubSource(install) {
  const match = /^(https?:\/\/(?:www\.)?github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(?:\.git)?(\/|@.+|\/(?:tree|commit|pull)\/.+)?$/.exec(install);
  if (!match) {
    return null;
  }
  const [, isUrl, owner, repo, rest] = match;
  // dist/plugin.whl is a wheel, and . and .. are not repositories
  if (/^\.+$/.test(repo) || repo.endsWith(".whl")) {
    return null;
  }
  let ref = null;
  if (rest && rest !== "/") {
    if (rest.startsWith("@")) {
      ref = rest.slice(1);
    } else if (!isUrl) {
      return null;
    } else {
      const [, page, value] = /^\/(tree|commit|pull)\/(.+?)\/?$/.exec(rest);
      if (page == "pull") {
        // The pull request itself, not its /files or /commits tab. GitHub
        // keeps a ref for each one, which works for those from forks too.
        if (!/^\d+$/.test(value)) {
          return null;
        }
        ref = `refs/pull/${value}/head`;
      } else {
        // All of it: a branch can have a / in its name
        ref = value;
      }
    }
    if (!isGitRef(ref)) {
      return null;
    }
  }
  return {repo: `${owner}/${repo}`, ref};
}

// Any other github.com URL that is not a wheel - an issue, a file, a list of
// releases - is a mistake, and micropip's error for it would not say why
function isOtherGithubUrl(install) {
  return /^https?:\/\/(www\.)?github\.com(\/|$)/.test(install) &&
    !githubSource(install) && !/\.whl([?#]|$)/.test(install);
}
// JS-END install

// ?repo=owner/repo or ?repo=https://github.com/owner/repo
async function githubRepoFiles(value) {
  const source = githubSource(value);
  if (!source) {
    throw new Error(`?repo=${value} must be owner/repo or a GitHub repository URL`);
  }
  const {repo, ref} = source;
  const step = startStep("Listing files in " + repo);
  const api = `https://api.github.com/repos/${repo}`;
  const dataFile = /\.(csv|tsv|json)$/i;
  async function listing(url) {
    const response = await fetch(url);
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(`Could not list ${repo}: HTTP ${response.status} ${error.message || response.statusText}`);
    }
    return response;
  }
  const directories = [api + "/contents" + (ref ? "?ref=" + encodeURIComponent(ref) : "")];
  let files = [];
  while (directories.length) {
    const response = await listing(directories.shift());
    const entries = await response.json();
    for (const entry of entries) {
      if (entry.type === "dir") {
        directories.push(entry.url);
      } else if (entry.type === "file" && entry.download_url && dataFile.test(entry.name)) {
        files.push(entry.download_url);
      }
    }
    // The Contents API stops at 1,000 entries per directory. Ask for the
    // whole tree if a listing may be incomplete or we would run out of
    // API requests before we could list the remaining directories.
    const remaining = Number(response.headers.get("X-RateLimit-Remaining") ?? Infinity);
    if (entries.length >= 1000 || (directories.length && directories.length >= remaining)) {
      const treeRef = encodeURIComponent(ref || "HEAD");
      const result = await listing(`${api}/git/trees/${treeRef}?recursive=1`);
      const {tree, truncated} = await result.json();
      if (truncated) {
        throw new Error(`GitHub could not list all the files in ${repo}: the repository is too large`);
      }
      files = tree.filter(entry => entry.type === "blob" && dataFile.test(entry.path))
        .map(entry => {
          const path = entry.path.split("/").map(encodeURIComponent).join("/");
          return `https://raw.githubusercontent.com/${repo}/${treeRef}/${path}`;
        });
      break;
    }
  }
  if (!files.length) {
    throw new Error(`No CSV, TSV or JSON files found in ${repo}`);
  }
  // Keep duplicate table names stable whichever listing we used. Each
  // download starts now, without waiting for Python or the other files.
  files.sort();
  files.forEach(prefetch);
  finishStep(step, {label: `Found ${files.length} data file${files.length === 1 ? "" : "s"} in ${repo}`});
  return files;
}

// JS-BEGIN sqlite
// Is this ?sqlite= a SQLite version number - 3.54.1, 3.54, 3.8.11.1?
function isSqliteVersion(value) {
  return /^\d+\.\d+(\.\d+){0,2}$/.test(value);
}

function sqliteVersionError(value) {
  return new Error(
    `?sqlite=${value} is not a SQLite version number, e.g. ?sqlite=3.54.1`
  );
}

// The wheel in wheels.json to use for ?sqlite=version on a Pyodide with these
// tags. Where there are several, the one built most recently.
function chooseSqliteWheel(index, version, pythonTag, platformTag) {
  const wheels = ((index && index.wheels) || []).filter(
    wheel => wheel.python_tag === pythonTag && wheel.platform_tag === platformTag
  );
  const matches = wheels.filter(wheel => wheel.sqlite_version === version);
  if (!matches.length) {
    // Most recent version first
    const numbers = v => String(v).split(".").map(Number);
    const available = [...new Set(wheels.map(wheel => wheel.sqlite_version))].sort(
      (a, b) => {
        const [x, y] = [numbers(a), numbers(b)];
        for (let i = 0; i < Math.max(x.length, y.length); i++) {
          if ((x[i] || 0) !== (y[i] || 0)) {
            return (y[i] || 0) - (x[i] || 0);
          }
        }
        return 0;
      }
    );
    throw new Error(
      `?sqlite=${version} is not available: there is no SQLite ${version} ` +
      `wheel for ${pythonTag} ${platformTag}. ` + (
        available.length
          ? `Available versions: ${available.join(", ")}`
          : "No SQLite versions are available for it."
      )
    );
  }
  // Date.parse() rather than comparing strings, in case the format changes
  const built = wheel => Date.parse(wheel.built) || 0;
  return matches.reduce((best, wheel) => (built(wheel) > built(best) ? wheel : best));
}

// The URL of the wheel for ?sqlite=version, looked up in wheels.json
async function findSqliteWheelUrl(version, baseUrl, pythonTag, platformTag) {
  if (!isSqliteVersion(version)) {
    throw sqliteVersionError(version);
  }
  const indexUrl = new URL("wheels.json", baseUrl).href;
  let index;
  try {
    const response = await fetch(indexUrl);
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    index = await response.json();
  } catch (error) {
    throw new Error(
      `?sqlite=${version} could not be used. Could not load ${indexUrl}: ` +
      ((error && error.message) || error)
    );
  }
  const wheel = chooseSqliteWheel(index, version, pythonTag, platformTag);
  return new URL(wheel.path, baseUrl).href;
}
// JS-END sqlite

function databaseFiles(sqliteUrls) {
  // Each database is saved as <name>.db, so <name> is what Datasette calls it.
  // Names must stay stable: they are part of every shared #/name/table link.
  // An at:// URI has .db in the middle of it, and is named after its rkey.
  const baseNames = sqliteUrls.map(
    url => isAtUri(url)
      ? parseDbshareUri(url).rkey
      : stem(url.split('.db')[0].split('/').slice(-1)[0])
  );
  const reservedNames = new Set(baseNames);
  const usedNames = new Set();

  return sqliteUrls.map((url, index) => {
    const baseName = baseNames[index];
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name)) {
      name = `${baseName}_${suffix}`;
      suffix += 1;
      // Do not take the name of another, differently named input file.
      while (reservedNames.has(name) || usedNames.has(name)) {
        name = `${baseName}_${suffix}`;
        suffix += 1;
      }
    }
    usedNames.add(name);
    return [name + ".db", url];
  });
}

// PYTHON-BEGIN bridge
const BRIDGE_PY = String.raw`
import asyncio
import re
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime


def _default_cookie_path(request_path):
    # RFC 6265 section 5.1.4
    if not request_path.startswith("/") or request_path.count("/") == 1:
        return "/"
    return request_path.rsplit("/", 1)[0]


def _path_matches(request_path, cookie_path):
    if request_path == cookie_path:
        return True
    if request_path.startswith(cookie_path):
        return cookie_path.endswith("/") or request_path[len(cookie_path)] == "/"
    return False


class CookieJar:
    """A minimal per-tab cookie jar.

    A service worker can neither read the Cookie request header nor set the
    Set-Cookie response header (both are forbidden header names), so cookies
    can never reach the browser's own cookie store. Instead the bridge keeps
    them here: Set-Cookie headers from Datasette are stored, and a Cookie
    header is synthesized for every subsequent request. This is what makes
    CSRF tokens, ds_actor sign-in, flash messages and plugin logins work."""

    def __init__(self):
        self._cookies = {}  # (name, path) -> value

    def header_for(self, request_path):
        matches = [
            (name, path, value)
            for (name, path), value in self._cookies.items()
            if _path_matches(request_path, path)
        ]
        # Longer paths first, as browsers do
        matches.sort(key=lambda item: -len(item[1]))
        return "; ".join("{}={}".format(name, value) for name, path, value in matches)

    def store(self, set_cookie, request_path):
        parts = [part.strip() for part in set_cookie.split(";")]
        if not parts or "=" not in parts[0]:
            return
        name, _, value = parts[0].partition("=")
        name = name.strip()
        value = value.strip()
        if not name:
            return
        attrs = {}
        for part in parts[1:]:
            key, _, attr_value = part.partition("=")
            attrs[key.strip().lower()] = attr_value.strip()
        path = attrs.get("path") or ""
        if not path.startswith("/"):
            path = _default_cookie_path(request_path)
        expired = False
        if "max-age" in attrs:
            try:
                expired = int(attrs["max-age"]) <= 0
            except ValueError:
                pass
        elif attrs.get("expires"):
            try:
                expires = parsedate_to_datetime(attrs["expires"])
                if expires.tzinfo is None:
                    expires = expires.replace(tzinfo=timezone.utc)
                expired = expires <= datetime.now(timezone.utc)
            except (TypeError, ValueError, IndexError):
                pass
        if expired:
            self._cookies.pop((name, path), None)
        else:
            self._cookies[(name, path)] = value

    def as_dict(self):
        return {name: value for (name, path), value in self._cookies.items()}


class ResponseStream:
    """Where the bridge delivers a response that the app sends in more than
    one piece - a server-sent events endpoint, a streaming CSV export - so
    that it reaches the browser as it is produced, not once it is complete.

    on_start(status, headers) is called once, followed by on_chunk(bytes) any
    number of times. Pieces sent in quick succession are combined, so that an
    export of a million rows is not a million messages: a chunk is passed on
    once FLUSH_BYTES have built up, or FLUSH_SECONDS after its first piece."""

    FLUSH_BYTES = 64 * 1024
    FLUSH_SECONDS = 0.02

    def __init__(self, on_start, on_chunk):
        self._on_start = on_start
        self._on_chunk = on_chunk
        self.started = False
        self.disconnected = False
        self._on_disconnect = []
        self._buffer = bytearray()
        self._timer = None

    def start(self, status, headers):
        self.started = True
        if not self.disconnected:
            self._on_start(status, headers)

    def write(self, chunk):
        if self.disconnected or not chunk:
            return
        self._buffer.extend(chunk)
        if len(self._buffer) >= self.FLUSH_BYTES:
            self.flush()
        elif self._timer is None:
            self._timer = asyncio.get_event_loop().call_later(
                self.FLUSH_SECONDS, self.flush
            )

    def flush(self):
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        if self._buffer:
            chunk = bytes(self._buffer)
            del self._buffer[:]
            if not self.disconnected:
                self._on_chunk(chunk)

    def disconnect(self):
        """The browser has stopped reading the response: it navigated away,
        or aborted the fetch(). The app is told with http.disconnect, as a
        server would tell it, and anything it still sends is discarded."""
        if self.disconnected:
            return
        self.disconnected = True
        self.flush()
        for callback in self._on_disconnect:
            callback()


class ASGIBridge:
    """Drives an ASGI app: runs the lifespan protocol once and handles HTTP
    requests one message-cycle at a time, returning a plain dict response.

    Pass handle() a ResponseStream to have a response that arrives in several
    pieces delivered through it instead - the dict returned then has an empty
    body and "streamed": True. A response sent in one piece is returned in
    the dict as usual."""

    def __init__(self, app, root_path=""):
        self.app = app
        self.root_path = root_path
        self.cookies = CookieJar()
        self._lifespan_task = None
        self._startup_complete = None
        self._recv_queue = None

    async def startup(self):
        loop = asyncio.get_event_loop()
        self._recv_queue = asyncio.Queue()
        self._startup_complete = loop.create_future()
        scope = {"type": "lifespan", "asgi": {"version": "3.0", "spec_version": "2.0"}}
        await self._recv_queue.put({"type": "lifespan.startup"})

        async def receive():
            return await self._recv_queue.get()

        async def send(message):
            t = message["type"]
            if t == "lifespan.startup.complete":
                if not self._startup_complete.done():
                    self._startup_complete.set_result(True)
            elif t == "lifespan.startup.failed":
                if not self._startup_complete.done():
                    self._startup_complete.set_exception(
                        RuntimeError(message.get("message", "lifespan startup failed"))
                    )

        async def run():
            try:
                await self.app(scope, receive, send)
            except Exception as exc:
                # Apps without lifespan support may raise; that's fine
                if not self._startup_complete.done():
                    self._startup_complete.set_result(False)
            finally:
                if not self._startup_complete.done():
                    self._startup_complete.set_result(False)

        self._lifespan_task = asyncio.ensure_future(run())
        await self._startup_complete

    async def handle(self, method, path, query_string, headers, body=b"",
                     scheme="http", host="localhost", port=80, raw_path=None,
                     stream=None):
        if isinstance(query_string, str):
            query_string = query_string.encode("latin-1")
        if isinstance(body, str):
            body = body.encode("utf-8")
        if body is None:
            body = b""

        raw_headers = []
        have_host = False
        cookie_values = []
        for name, value in headers:
            lower = name.lower()
            if lower == "host":
                have_host = True
            if lower == "cookie":
                cookie_values.append(value)
                continue
            raw_headers.append((lower.encode("latin-1"), value.encode("latin-1")))
        jar_cookies = self.cookies.header_for(path)
        if jar_cookies:
            cookie_values.append(jar_cookies)
        if cookie_values:
            raw_headers.append((b"cookie", "; ".join(cookie_values).encode("latin-1")))
        if not have_host:
            # A service worker cannot forward the browser-managed Host header,
            # so synthesize one - including any non-default port, otherwise
            # absolute URLs generated by the app point at the wrong place.
            host_header = host
            if int(port) not in (80, 443):
                host_header = host + ":" + str(int(port))
            raw_headers.append((b"host", host_header.encode("latin-1")))

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": method.upper(),
            "scheme": scheme,
            "path": path,
            "raw_path": (raw_path if raw_path is not None else path).encode("utf-8"),
            "query_string": query_string,
            "root_path": self.root_path,
            "headers": raw_headers,
            "server": (host, int(port)),
            "client": ("127.0.0.1", 0),
        }

        request_messages = [{"type": "http.request", "body": body, "more_body": False}]
        # Set once the response has been sent, or the browser stops reading it
        response_complete = asyncio.Event()
        if stream is not None:
            stream._on_disconnect.append(response_complete.set)

        async def receive():
            if request_messages:
                return request_messages.pop(0)
            # Block like a real server until the response has been sent
            await response_complete.wait()
            return {"type": "http.disconnect"}

        response = {"status": 500, "headers": [], "body": bytearray()}

        async def send(message):
            t = message["type"]
            if t == "http.response.start":
                response["status"] = message["status"]
                response["headers"] = []
                for name, value in message.get("headers", []):
                    name = name.decode("latin-1")
                    value = value.decode("latin-1")
                    if name.lower() == "set-cookie":
                        self.cookies.store(value, path)
                    else:
                        response["headers"].append([name, value])
            elif t == "http.response.body":
                chunk = message.get("body", b"") or b""
                more_body = bool(message.get("more_body"))
                if stream is not None and (more_body or stream.started):
                    # More than one piece: pass each on as it arrives
                    if not stream.started:
                        stream.start(response["status"], response["headers"])
                    stream.write(chunk)
                else:
                    response["body"].extend(chunk)
                if not more_body:
                    response_complete.set()

        try:
            await self.app(scope, receive, send)
        finally:
            response_complete.set()
            if stream is not None:
                stream.flush()

        result = {
            "status": response["status"],
            "headers": response["headers"],
            "body": bytes(response["body"]),
        }
        if stream is not None and stream.started:
            result["streamed"] = True
        return result


HARDCODED_ATTRIBUTE_RE = re.compile(
    rb"""(\s(?:href|action|src|formaction)=["'])/-/""", re.IGNORECASE
)


def datasette_base_url_fixes(app, base_url):
    """Work around places where Datasette does not fully honor base_url.

    1. Datasette 1.0a base.html hardcodes the "Jump to" navigation search
       endpoint as url="/-/jump", so its fetch() escapes the app prefix.
    2. Some URLs double-apply base_url, because urls.path() is passed a path
       derived from request.path, which already includes base_url: the
       table/row/query export links, and the redirect after submitting the
       table filter form in Datasette 0.x.
    3. Some redirects (e.g. the 1.0a /db?sql= -> /db/-/query redirect) send
       a Location without the base_url prefix.

    base_url includes a random per-tab session id, so a doubled prefix such as
    /app/3f2a9c/app/3f2a9c/ can only ever be this bug - it is safe to collapse
    it everywhere."""
    prefix = base_url.rstrip("/").encode("latin-1")
    doubled = prefix + prefix + b"/"
    single = prefix + b"/"
    rewrite_types = (b"text/html", b"application/json")

    def fix_body(body):
        if doubled in body:
            body = body.replace(doubled, single)
        return body

    def fix_location(value):
        value = fix_body(value)
        if (
            value.startswith(b"/")
            and not value.startswith(b"//")
            and value != prefix
            and not value.startswith(single)
        ):
            value = prefix + value
        return value

    async def wrapped(scope, receive, send):
        if scope["type"] != "http":
            await app(scope, receive, send)
            return
        state = {"rewrite": False, "html": False, "chunks": []}

        async def send_wrapper(message):
            if message["type"] == "http.response.start":
                headers = []
                for key, value in message.get("headers", []):
                    lower = key.lower()
                    if lower == b"location":
                        value = fix_location(value)
                    elif lower == b"content-type":
                        content_type = value.lower()
                        state["rewrite"] = any(t in content_type for t in rewrite_types)
                        state["html"] = b"text/html" in content_type
                    headers.append((key, value))
                if state["rewrite"]:
                    # Body length may change
                    headers = [(k, v) for k, v in headers if k.lower() != b"content-length"]
                await send({**message, "headers": headers})
            elif message["type"] == "http.response.body" and state["rewrite"]:
                # Buffer the whole body and rewrite it once, so a pattern
                # split across two chunks is not missed
                state["chunks"].append(message.get("body", b"") or b"")
                if message.get("more_body"):
                    return
                body = fix_body(b"".join(state["chunks"]))
                state["chunks"] = []
                if state["html"]:
                    body = body.replace(b'"/-/jump"', b'"' + prefix + b'/-/jump"')
                    # Plugins sometimes hardcode root-relative /-/ URLs, e.g.
                    # action="/-/password-tool". If Datasette Lite is served
                    # from a subdirectory those navigations would escape the
                    # service worker's scope entirely, so fix them here.
                    # The regular expression is slow - seconds, for a page
                    # of tens of megabytes - so it is only run on a body
                    # that has something in it for it to match.
                    if b'="/-/' in body or b"='/-/" in body:
                        body = HARDCODED_ATTRIBUTE_RE.sub(
                            lambda m: m.group(1) + prefix + b"/-/", body
                        )
                await send({**message, "body": body})
            else:
                await send(message)

        await app(scope, receive, send_wrapper)

    return wrapped
`;
// PYTHON-END bridge

// PYTHON-BEGIN startup
const STARTUP_PY = String.raw`
# https://github.com/pyodide/pyodide/issues/3880#issuecomment-1560130092
import os, sys
import csv
import json
from urllib.parse import unquote
os.link = os.symlink
# Recent platformdirs releases (imported by Datasette's vendored pint) call
# os.geteuid(), which Pyodide does not provide
if not hasattr(os, "geteuid"):
    os.geteuid = os.getuid

# Pyodide is built without OpenSSL, so hashlib lacks the functions OpenSSL
# provides. datasette-auth-passwords (and anything else that hashes passwords
# the standard way) needs pbkdf2_hmac: this is the pure Python implementation
# CPython itself shipped as a fallback until Python 3.12.
import hashlib
if not hasattr(hashlib, "pbkdf2_hmac"):
    _trans_5C = bytes((x ^ 0x5C) for x in range(256))
    _trans_36 = bytes((x ^ 0x36) for x in range(256))

    def _pbkdf2_hmac(hash_name, password, salt, iterations, dklen=None):
        if not isinstance(hash_name, str):
            raise TypeError(hash_name)
        if not isinstance(password, (bytes, bytearray)):
            password = bytes(memoryview(password))
        if not isinstance(salt, (bytes, bytearray)):
            salt = bytes(memoryview(salt))
        inner = hashlib.new(hash_name)
        outer = hashlib.new(hash_name)
        blocksize = getattr(inner, "block_size", 64)
        if len(password) > blocksize:
            password = hashlib.new(hash_name, password).digest()
        password = password + b"\x00" * (blocksize - len(password))
        inner.update(password.translate(_trans_36))
        outer.update(password.translate(_trans_5C))

        def prf(msg, inner=inner, outer=outer):
            icpy = inner.copy()
            ocpy = outer.copy()
            icpy.update(msg)
            ocpy.update(icpy.digest())
            return ocpy.digest()

        if iterations < 1:
            raise ValueError(iterations)
        if dklen is None:
            dklen = outer.digest_size
        if dklen < 1:
            raise ValueError(dklen)
        dkey = b""
        loop = 1
        while len(dkey) < dklen:
            prev = prf(salt + loop.to_bytes(4, "big"))
            rkey = int.from_bytes(prev, "big")
            for _ in range(iterations - 1):
                prev = prf(prev)
                rkey ^= int.from_bytes(prev, "big")
            loop += 1
            dkey += rkey.to_bytes(inner.digest_size, "big")
        return dkey[:dklen]

    hashlib.pbkdf2_hmac = _pbkdf2_hmac

settings = json.loads(settings_json)
to_load = settings["to_load"]
sources = settings["sources"]

# Increase CSV field size limit to maximim possible
# https://stackoverflow.com/a/15063941
field_size_limit = sys.maxsize

while True:
    try:
        csv.field_size_limit(field_size_limit)
        break
    except OverflowError:
        field_size_limit = int(field_size_limit / 10)


import contextlib
from js import download, startStep, finishStep, renameStep


@contextlib.contextmanager
def step(label):
    """A step shown on the loading screen: in progress for as long as the
    with block runs. Steps can overlap - the downloads are steps too, and
    carry on while these run. Yields an id for renameStep()."""
    step_id = startStep(label)
    yield step_id
    finishStep(step_id)


async def fetch_bytes(url):
    # The worker started downloading every file named in the page's URL
    # before Python was loaded: this waits for the one asked for, which is
    # its own step on the loading screen
    result = await download(url)
    if not result.ok:
        raise ValueError("Could not load {}: HTTP {}".format(url, result.status))
    return result.bytes.to_bytes()


def file_name(url):
    "The last part of a URL's path, for naming a file on the loading screen"
    return url.split("?")[0].split("#")[0].rstrip("/").split("/")[-1] or url


class SourceZipError(ValueError):
    "A repository that cannot be installed straight from its source"


def install_source_zip(zip_bytes, site_packages):
    """Install a pure Python package from a zip of its GitHub repository, as
    served by https://github.com/<owner>/<repo>/archive/<ref>.zip

    Nothing is built: this copies the package (or single module) out of the
    zip into site_packages and writes a .dist-info directory next to it.
    That directory is what makes the package count as installed - it is
    where Datasette finds a plugin's entry point, and without it anything
    that requires the package would have micropip install a second copy
    from PyPI.

    The code is looked for where build backends look by default: a package
    or module named after the project, at the top of the repository or in
    src/. Failing that, any packages found in one of those two places.

    Returns (name, version, dependencies, commit). The dependencies are the
    requirement strings from the zip's pyproject.toml, which the caller needs
    to install. commit is the SHA GitHub records in the zip, or None.

    Raises SourceZipError, before anything is written, for a repository that
    cannot be installed this way."""
    import io
    import pathlib
    import re
    import tomllib
    import zipfile

    archive = zipfile.ZipFile(io.BytesIO(zip_bytes))
    names = [name for name in archive.namelist() if not name.endswith("/")]
    # Everything is inside one directory, named after the repository and ref
    roots = set(name.split("/", 1)[0] for name in archive.namelist())
    if len(roots) != 1:
        raise ValueError("Not a GitHub source zip: expected one top level directory")
    root = roots.pop() + "/"
    for name in names:
        if any(part in ("", ".", "..") for part in name.split("/")):
            raise ValueError("Unsafe path in zip: " + name)
    files = set(names)
    if root + "pyproject.toml" not in files:
        raise SourceZipError("it has no pyproject.toml")
    project = tomllib.loads(archive.read(root + "pyproject.toml").decode("utf-8")).get("project") or {}
    name = project.get("name")
    if not name:
        raise SourceZipError("its pyproject.toml has no [project] name")
    dependencies = list(project.get("dependencies") or [])

    # Where is the code? (directory it is in, package directory or module file)
    normalized = re.sub(r"[-_.]+", "_", name).lower()
    found = []
    bases = (root + "src/", root)
    for base in bases:
        if base + normalized + "/__init__.py" in files:
            found = [(base, normalized + "/")]
            break
        if base + normalized + ".py" in files:
            found = [(base, normalized + ".py")]
            break
    for base in bases:
        if found:
            break
        # Not named after the project: any packages there are, other than
        # the ones that are never the code itself
        packages = set(
            path[len(base):].split("/")[0]
            for path in files
            if path.startswith(base) and path[len(base):].count("/") == 1
            and path.endswith("/__init__.py")
        ) - {"tests", "test", "docs", "doc", "examples", "example", "scripts", "tools", "benchmarks"}
        found = [(base, package + "/") for package in sorted(packages)]
    if not found:
        raise SourceZipError(
            "could not find its Python code - looked for {0}/__init__.py and "
            "{0}.py, at the top of the repository and in src/".format(normalized)
        )

    version = project.get("version")
    if not version:
        # A dynamic version: look for __version__ = "..." in the code
        for base, code in found:
            candidates = [code] if code.endswith(".py") else [
                code + "version.py", code + "__version__.py", code + "__about__.py", code + "__init__.py"
            ]
            for candidate in candidates:
                if base + candidate in files:
                    match = re.search(
                        r"""^__version__\s*=\s*["']([^"']+)["']""",
                        archive.read(base + candidate).decode("utf-8"),
                        re.M,
                    )
                    if match:
                        version = match.group(1)
                        break
            if version:
                break
    if not version:
        raise SourceZipError(
            "could not find its version number - it needs a version in "
            "pyproject.toml, or a __version__ in the package"
        )
    # GitHub stores the commit the zip was made from as the zip's comment
    comment = archive.comment.decode("ascii", "replace").strip()
    commit = comment if re.fullmatch(r"[0-9a-f]{40}", comment) else None

    site_packages = pathlib.Path(site_packages)
    for base, code in found:
        for path in names:
            if path.startswith(base + code):
                target = site_packages.joinpath(*path[len(base):].split("/"))
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.read(path))

    dist_info = site_packages / "{}-{}.dist-info".format(normalized, version)
    dist_info.mkdir(parents=True, exist_ok=True)
    metadata = ["Metadata-Version: 2.1", "Name: " + name, "Version: " + version]
    metadata.extend("Requires-Dist: " + dependency for dependency in dependencies)
    (dist_info / "METADATA").write_text("\n".join(metadata) + "\n")
    (dist_info / "INSTALLER").write_text("datasette-lite\n")
    entry_points = {"console_scripts": project.get("scripts") or {}}
    entry_points.update(project.get("entry-points") or {})
    lines = []
    for group, entries in entry_points.items():
        if entries:
            lines.append("[{}]".format(group))
            lines.extend("{} = {}".format(key, value) for key, value in entries.items())
            lines.append("")
    (dist_info / "entry_points.txt").write_text("\n".join(lines))
    return name, version, dependencies, commit


def install_datasette_source(zip_bytes, site_packages):
    """Install Datasette from a zip of its GitHub repository, for ?ref=.
    Returns (version, dependencies, commit) - see install_source_zip()."""
    try:
        return install_source_zip(zip_bytes, site_packages)[1:]
    except SourceZipError as ex:
        raise ValueError(
            "This version of Datasette cannot be run from source: {}. For an "
            "older release use its version number, e.g. ?ref=0.64.2".format(ex)
        )


def use_pysqlite3_as_sqlite3():
    """Make "import sqlite3" give pysqlite3, which has the SQLite version
    that ?sqlite= asked for compiled in.

    Datasette and sqlite-utils use pysqlite3 by themselves if it is
    installed. Plugins do not, and nor does the code below that loads CSV
    and SQL files: without this they would use the SQLite built into Pyodide,
    and "except sqlite3.OperationalError" in a plugin would not catch an
    error raised by pysqlite3."""
    import sys
    import pysqlite3
    import pysqlite3.dbapi2
    sys.modules["sqlite3"] = pysqlite3
    sys.modules["sqlite3.dbapi2"] = pysqlite3.dbapi2


import micropip
import importlib, importlib.metadata
import site
if settings["sqlite_wheel_url"]:
    # ?sqlite= - before Datasette is installed, and before anything has
    # imported sqlite3
    with step("Installing SQLite " + settings["sqlite_version"]):
        try:
            await micropip.install(settings["sqlite_wheel_url"])
        except Exception as ex:
            raise ValueError("?sqlite={} could not be used. Could not install {}: {}".format(
                settings["sqlite_version"], settings["sqlite_wheel_url"], ex
            ))
        use_pysqlite3_as_sqlite3()
with step("Installing Datasette") as install_step:
    # One call, so that all three are looked up and downloaded together.
    # They cannot go in the call that installs Datasette as well: micropip
    # resolves the requirements of one call concurrently, and a dependency
    # of Datasette that asks for any idna can be given the one bundled with
    # Pyodide before idna>=3.18 has been found on PyPI.
    await micropip.install([
        # Pyodide bundles idna 3.11, but httpx2 (used by Datasette 1.0 alphas) needs >=3.18
        "idna>=3.18",
        "python-multipart==0.0.15",
        # To avoid possible 'from typing_extensions import deprecated' error:
        "typing-extensions>=4.12.2",
    ])
    if settings["datasette_source_url"]:
        # ?ref= named a branch, tag or commit: run Datasette from its source
        try:
            source_zip = await fetch_bytes(settings["datasette_source_url"])
        except ValueError as ex:
            if "HTTP 404" in str(ex):
                raise ValueError(
                    "?ref={} is not a branch, tag or commit in the Datasette "
                    "repository on GitHub".format(settings["datasette_source_ref"])
                )
            raise
        source_version, source_dependencies, source_commit = install_datasette_source(
            source_zip, site.getsitepackages()[0]
        )
        del source_zip
        importlib.invalidate_caches()
        renameStep(install_step, "Installing Datasette {}{}".format(
            source_version, " (commit {})".format(source_commit[:7]) if source_commit else ""
        ))
        await micropip.install(source_dependencies, pre=True)
    else:
        try:
            await micropip.install(settings["datasette_to_install"], pre=settings["pre"])
        except ValueError:
            # Older Datasette releases: workaround for "Requested 'h11<0.13,>=0.11',
            # but h11==0.13.0 is already installed". Only used as a fallback, as
            # recent releases don't need these pins
            await micropip.install("h11==0.12.0")
            await micropip.install("httpx==0.23")
            await micropip.install(settings["datasette_to_install"], pre=settings["pre"])
        renameStep(install_step, "Installing Datasette " + importlib.metadata.version("datasette"))
import re


try:
    from packaging.requirements import Requirement
except ImportError:
    try:
        # micropip carries its own copy
        from micropip._vendored.packaging.src.packaging.requirements import Requirement
    except ImportError:
        Requirement = None


async def install_with_fallback(requirement, pre=False):
    """A plugin, or one of its dependencies, may need a wheel from wheels/."""
    tried = set()
    while True:
        try:
            await micropip.install(requirement, pre=pre)
            return
        except ValueError as ex:
            # micropip reports the unsatisfied requirement, even when it
            # is a dependency several levels down.
            match = re.match(r"Can't find a pure Python 3 wheel for '(.+)'\.", str(ex))
            if not match or Requirement is None:
                raise
            missing = Requirement(match.group(1))
            name = normalize_name(missing.name)
            if name in tried or missing.url:
                raise
            tried.add(name)
            # The parent already satisfied any marker, e.g. extra == "csv".
            # Installing separately would lose the parent's extras.
            missing.marker = None
        # Ask micropip to resolve just the missing requirement against
        # Lite's Simple API index. It still checks versions and wheel tags.
        # PyPI is available for dependencies of the fallback wheel.
        with step("Looking for a fallback wheel for " + name):
            await micropip.install(
                str(missing), pre=pre, index_urls=[settings["wheel_index"], "PYPI"]
            )


async def install_resolving_conflicts(requirement, attempts=5, pre=False):
    """micropip can't upgrade an already installed package, so a plugin that
    needs e.g. click>=8.3.1 fails if Datasette already pulled in Pyodide's
    bundled click 8.1.7. Nothing has been imported yet at this point, so it is
    safe to uninstall the conflicting package and install what was asked for."""
    for _ in range(attempts):
        try:
            await install_with_fallback(requirement, pre=pre)
            return
        except ValueError as ex:
            match = re.search(r"Requested '(.+?)', but (\S+)==\S+ is already installed", str(ex))
            if not match:
                raise
            micropip.uninstall(match.group(2))
            await install_with_fallback(match.group(1))
    await install_with_fallback(requirement, pre=pre)


def normalize_name(name):
    "A package name as PyPI compares them: Datasette_Leaflet is datasette-leaflet"
    return re.sub(r"[-_.]+", "-", name).lower()


def requirement_name(requirement):
    """The name of the package that an ?install= value installs, normalized:
    datasette-leaflet for datasette-leaflet>=0.3 and for the URL of one of
    its wheels. None if it cannot be told."""
    wheel = re.search(r"([^/?#]+)\.whl(?:[?#]|$)", requirement)
    if wheel:
        return normalize_name(wheel.group(1).split("-")[0])
    match = re.match(r"[A-Za-z0-9][A-Za-z0-9._-]*", requirement.strip())
    return normalize_name(match.group(0)) if match else None


async def install_plugin(install, in_place=False):
    """Install one ?install= value. Returns the normalized name of the
    package it installed, or None if that cannot be told.

    When Datasette itself is a preview release so are the plugins: plugin
    releases that support a Datasette alpha are published as alphas too, and
    the stable ones often do not work with it.

    in_place is for a Datasette that is already running - see
    change_plugins(). A package that has been imported cannot be swapped for
    another version, so a conflict is then left as the error it is."""
    install_requirements = install_with_fallback if in_place else install_resolving_conflicts
    if not install["source_url"]:
        name = requirement_name(install["requirement"])
        with step("Installing " + install["requirement"]) as plugin_step:
            await install_requirements(install["requirement"], pre=settings["pre"])
            # Named once it is known which version that is. The URL of a
            # wheel already says, and is left as it is.
            if name and ".whl" not in install["requirement"]:
                try:
                    renameStep(plugin_step, "Installing {} {}".format(
                        re.match(r"[A-Za-z0-9._-]+", install["requirement"].strip()).group(0),
                        importlib.metadata.version(name),
                    ))
                except importlib.metadata.PackageNotFoundError:
                    pass
        return name
    # ?install=owner/repo, owner/repo@ref or a GitHub URL: run the plugin
    # from the source in that repository
    with step("Installing " + install["repo"]) as plugin_step:
        try:
            plugin_zip = await fetch_bytes(install["source_url"])
        except ValueError as ex:
            if "HTTP 404" in str(ex):
                if install["ref"]:
                    raise ValueError(
                        "?install={} could not be used: {} is not a branch, tag or commit in "
                        "a public {} repository on GitHub".format(
                            install["requirement"], install["ref"], install["repo"].split("@")[0]
                        )
                    )
                raise ValueError("?install={} could not be used: there is no public {} repository on GitHub".format(
                    install["requirement"], install["repo"]
                ))
            if "HTTP 403" in str(ex):
                raise ValueError(
                    "?install={} could not be used: the proxy that Datasette Lite downloads "
                    "GitHub repositories through does not serve {}".format(
                        install["requirement"], install["repo"].split("@")[0]
                    )
                )
            raise
        try:
            plugin_name, plugin_version, plugin_dependencies, plugin_commit = install_source_zip(
                plugin_zip, site.getsitepackages()[0]
            )
        except SourceZipError as ex:
            raise ValueError("?install={} cannot be installed from its source: {}".format(
                install["requirement"], ex
            ))
        del plugin_zip
        importlib.invalidate_caches()
        renameStep(plugin_step, "Installing {} {} from {}{}".format(
            plugin_name, plugin_version, install["repo"],
            " (commit {})".format(plugin_commit[:7]) if plugin_commit else ""
        ))
        if plugin_dependencies:
            await install_requirements(plugin_dependencies, pre=settings["pre"])
    return normalize_name(plugin_name)


# ?install= value -> the name of the package it installed, for every value
# installed since Python started. Those in use by the running Datasette are
# active_installs: the Manage plugins dialog can take one out of use, but
# what it installed stays installed.
known_installs = {}
for install in settings["installs"]:
    known_installs[install["requirement"]] = await install_plugin(install)
active_installs = dict(known_installs)


async def install_missing_requirements():
    """Some packages built into the Pyodide distribution do not list their
    dependencies - starlette lists none, so a plugin that needs starlette gets
    it without anyio and fails on import. micropip trusts that list, so check
    what is installed against each package's own metadata and install
    anything that is missing."""
    from importlib.metadata import distributions
    if Requirement is None:
        return

    normalize = normalize_name

    # A fix can itself bring in a package with the same problem
    for _ in range(3):
        installed = {normalize(dist.metadata["Name"]) for dist in distributions()}
        missing = set()
        for dist in distributions():
            for line in dist.requires or []:
                requirement = Requirement(line)
                # Skips optional extras, and requirements for other platforms
                if requirement.marker and not requirement.marker.evaluate({"extra": ""}):
                    continue
                # Never replace a direct URL with a package from an index.
                if requirement.url:
                    continue
                if normalize(requirement.name) not in installed:
                    missing.add(requirement.name + str(requirement.specifier))
        if not missing:
            return
        with step("Installing missing dependencies: " + ", ".join(sorted(missing))):
            for spec in sorted(missing):
                try:
                    await install_with_fallback(spec)
                except Exception:
                    # Not installable here - leave it to fail where it is used,
                    # as it would have without this check
                    pass


if settings["installs"]:
    await install_missing_requirements()

# The database files. These have been downloading since the worker started:
# they are collected here, after the installs, so that neither waits for
# the other.
import sqlite3
names = []
for name, url in to_load:
    if url:
        content = await fetch_bytes(url)
        with open(name, "wb") as fp:
            fp.write(content)
        del content
    else:
        sqlite3.connect(name).execute("vacuum")
    names.append(name)

# Execute any ?sql=URL SQL
for sql_url in [url for kind, urls in sources if kind == "sql" for url in urls]:
    # Fetch that SQL and execute it
    sql = (await fetch_bytes(sql_url)).decode("utf-8")
    with step("Running SQL from " + file_name(sql_url)):
        sqlite3.connect("data.db").executescript(sql)

# Import data from ?repo=, ?csv=, ?json= and ?parquet=.
# These functions are also used to load more of them once Datasette is
# running - see "Loading more data" below.
IMPORT_TYPES = ("repo", "csv", "json", "parquet")


def table_names_for(sources):
    """The table each imported file goes into, named after its URL:
    {(source_type, index of the URL among those of its type): table}.
    Names must stay stable: they are part of every shared #/data/table link."""
    assigned = {}
    table_names = set()
    for source_type, urls in sources:
        if source_type not in IMPORT_TYPES:
            continue
        for index, url in enumerate(urls):
            if source_type == "repo":
                bit = unquote(file_name(url)).rsplit(".", 1)[0]
            else:
                bit = url.split("/")[-1].split(".")[0].split("?")[0]
            bit = bit.strip()
            if not bit:
                bit = "table"
            prefix = 0
            base_bit = bit
            # SQLite table names are case insensitive
            while bit.lower() in table_names:
                prefix += 1
                bit = "{}_{}".format(base_bit, prefix)
            table_names.add(bit.lower())
            assigned[(source_type, index)] = bit
    return assigned


async def prepare_import(source_type):
    "Install what import_rows() needs for this type of file"
    try:
        # Datasette 1.0 alphas already depend on sqlite-utils 4
        import sqlite_utils
    except ImportError:
        with step("Installing sqlite-utils"):
            await install_resolving_conflicts("sqlite-utils==3.28")
    if source_type == "parquet":
        # pyarrow and pandas come from the Pyodide distribution
        await micropip.install("pyarrow")


def import_rows(db, bit, source_type, url, source_bytes):
    "Import a file into the table called bit of db, a sqlite_utils.Database"
    from io import BytesIO, TextIOWrapper
    from itertools import islice
    from sqlite_utils.utils import rows_from_file, TypeTracker, Format
    from_repo = source_type == "repo"
    if from_repo:
        source_type = file_name(url).rsplit(".", 1)[-1].lower()
    if source_type in ("csv", "tsv"):
        fp = BytesIO(source_bytes)
        tracker = TypeTracker()
        if source_type == "tsv":
            delimiter = "\t"
        else:
            # Auto-detect CSV delimiter (comma vs semicolon)
            sample = b"".join(islice(fp, 5))
            fp.seek(0)
            delimiter = ";" if sample.count(b";") > sample.count(b",") else ","
        if delimiter == ";":
            reader = csv.reader(TextIOWrapper(fp, encoding="utf-8-sig", errors="ignore"), delimiter=";")
            headers = next(reader, [])
            rows = (dict(zip(headers, row)) for row in reader)
        else:
            rows, _ = rows_from_file(fp, Format.TSV if source_type == "tsv" else Format.CSV)
        db[bit].insert_all(tracker.wrap(rows), alter=True)
        if from_repo and not tracker.types:
            # A file with just a header still gets an empty table
            text = TextIOWrapper(BytesIO(source_bytes), encoding="utf-8-sig")
            headers = next(csv.reader(text, delimiter=delimiter), [])
            db[bit].create({column: str for column in headers} or {"value": str})
        else:
            db[bit].transform(types=tracker.types)
    elif source_type == "json":
        pk = None
        json_bytes = source_bytes
        try:
            json_data = json.loads(json_bytes)
        except json.decoder.JSONDecodeError:
            # Maybe it's newline-delimited JSON?
            # This will raise an unhandled exception if not
            json_data = [json.loads(line) for line in json_bytes.splitlines() if line.strip()]
        if isinstance(json_data, dict) and all(isinstance(v, dict) for v in json_data.values()):
            fixed = []
            pk = "_key"
            for key, value in json_data.items():
                value["_key"] = key
                fixed.append(value)
            json_data = fixed
        elif isinstance(json_data, dict):
            object_lists = [
                value for value in json_data.values()
                if (
                    isinstance(value, list)
                    and value
                    and all(isinstance(item, dict) for item in value)
                )
            ]
            if object_lists:
                json_data = max(object_lists, key=len)
        if from_repo:
            # Repositories often include single documents like package.json,
            # lists of strings or empty files alongside their tabular data.
            if not isinstance(json_data, list):
                json_data = [json_data]
            if not json_data:
                db[bit].create({"value": str})
                return
            if any(not isinstance(item, dict) or not item for item in json_data):
                json_data = [{"value": item} for item in json_data]
        assert isinstance(json_data, list), "JSON data must be a list of objects"
        db[bit].insert_all(json_data, pk=pk, alter=True)
    elif source_type == "parquet":
        import pyarrow.parquet
        with open("parquet.parquet", "wb") as fp:
            fp.write(source_bytes)
        df = pyarrow.parquet.read_table("parquet.parquet").to_pandas()
        # sqlite-utils can't store pandas Timestamps - use ISO strings
        for column in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
            df[column] = df[column].map(
                lambda value: None if value != value else value.isoformat()
            )
        db[bit].insert_all(df.to_dict(orient="records"), alter=True)


# Relationships: ?pk=table.column and ?fk=table.column:other_table declare
# primary keys and foreign keys for the tables of the data database, so that
# Datasette shows foreign key values as labelled links and detects the
# many-to-many relationships that go through junction tables. ?fk=auto guesses
# them from column names. They are applied once every file in the URL has been
# imported, and again after a "Load" button imports another file. A parameter
# that cannot be applied stops Datasette from starting, with a message that
# names it: the loading screen is gone by the time anyone could read a warning.
def parse_pk(value):
    "?pk=movies.id or ?pk=movie_actors.movie_id,person_id -> (table, columns)"
    table, dot, columns = value.partition(".")
    columns = [column.strip() for column in columns.split(",") if column.strip()]
    if not (table and dot and columns):
        raise ValueError(
            "?pk={}: expected table.column or table.column1,column2".format(value)
        )
    return table, columns


def parse_fk(value):
    """?fk=movie_actors.movie_id:movies or ?fk=movie_actors.movie_id:movies.id
    -> (table, column, other_table, other_column or None for its primary key)"""
    source, colon, target = value.partition(":")
    table, dot, column = source.partition(".")
    other_table, _, other_column = target.partition(".")
    if not (colon and table and dot and column and other_table):
        raise ValueError(
            "?fk={}: expected table.column:other_table "
            "or table.column:other_table.column".format(value)
        )
    return table, column, other_table, other_column or None


def quote_identifier(name):
    return "[{}]".format(name.replace("]", "]]"))


def values_unique(db, table, columns):
    "True if these columns have no nulls and no repeated value, or pair of values"
    quoted = [quote_identifier(column) for column in columns]
    sql = (
        "select exists (select 1 from {table} where {nulls})"
        " or exists (select 1 from {table} group by {columns} having count(*) > 1)"
    ).format(
        table=quote_identifier(table),
        nulls=" or ".join("{} is null".format(column) for column in quoted),
        columns=", ".join(quoted),
    )
    return not db.execute(sql).fetchone()[0]


def set_primary_key(db, table, columns, param):
    "Make columns the primary key of table, unless they are already"
    if not db[table].exists():
        raise ValueError("{}: no table called {}".format(param, table))
    for column in columns:
        if column not in db[table].columns_dict:
            raise ValueError(
                "{}: {} has no column called {}".format(param, table, column)
            )
    if db[table].pks == columns:
        return
    if not values_unique(db, table, columns):
        raise ValueError(
            "{}: {} cannot be the primary key of {}, its values are not unique "
            "or some are null".format(param, ", ".join(columns), table)
        )
    db[table].transform(pk=columns[0] if len(columns) == 1 else tuple(columns))


def add_foreign_key(db, table, column, other_table, other_column, param):
    "Make column a foreign key to other_table - to its primary key by default"
    if not db[table].exists():
        raise ValueError("{}: no table called {}".format(param, table))
    if column not in db[table].columns_dict:
        raise ValueError("{}: {} has no column called {}".format(param, table, column))
    if not db[other_table].exists():
        raise ValueError("{}: no table called {}".format(param, other_table))
    if other_column is None:
        pks = db[other_table].pks
        if pks == ["rowid"] or len(pks) != 1:
            raise ValueError(
                "{}: {} has no single-column primary key - add ?pk={}.column, "
                "or name the column as ?fk={}.{}:{}.column".format(
                    param, other_table, other_table, table, column, other_table
                )
            )
        other_column = pks[0]
    elif other_column not in db[other_table].columns_dict:
        raise ValueError(
            "{}: {} has no column called {}".format(param, other_table, other_column)
        )
    for fk in db[table].foreign_keys:
        if fk.column == column and (fk.other_table, fk.other_column) != (other_table, other_column):
            raise ValueError(
                "{}: {}.{} is already a foreign key to {}.{}".format(
                    param, table, column, fk.other_table, fk.other_column
                )
            )
    db[table].add_foreign_key(column, other_table, other_column, ignore=True)


def auto_relationships(db):
    """?fk=auto: a column called X_id is a foreign key to the table called X,
    Xs or Xes - or Xies when X ends in y - if there is one whose id column
    has unique values, which becomes that table's primary key. Columns that
    are already foreign keys are left alone, as are irregular plurals such as
    person_id and people. A table whose only two such columns are its only
    key, and in which no pair of values appears twice, gets those two columns
    as its primary key, so that Datasette can edit the links through it.
    Returns the primary keys and foreign keys to add, in that order."""
    tables = db.table_names()
    by_lower = {name.lower(): name for name in tables}
    pks = []
    fks = []
    for table in tables:
        existing = {fk.column for fk in db[table].foreign_keys}
        found = []
        for column in db[table].columns_dict:
            if column in existing or len(column) <= 3 or not column.lower().endswith("_id"):
                continue
            stem = column[:-3].lower()
            candidates = [stem, stem + "s", stem + "es"]
            if stem.endswith("y"):
                candidates.append(stem[:-1] + "ies")
            for candidate in candidates:
                other = by_lower.get(candidate)
                if other is None or other == table:
                    continue
                other_pks = db[other].pks
                if other_pks == ["rowid"]:
                    other_column = next(
                        (c for c in db[other].columns_dict if c.lower() == "id"), None
                    )
                    if other_column is None or not values_unique(db, other, [other_column]):
                        continue
                    if (other, [other_column]) not in pks:
                        pks.append((other, [other_column]))
                elif len(other_pks) == 1:
                    other_column = other_pks[0]
                else:
                    continue
                fks.append((table, column, other, other_column))
                found.append(column)
                break
        if len(found) == 2 and db[table].pks == ["rowid"] and values_unique(db, table, found):
            pks.append((table, found))
    return pks, fks


# Parsed now so that a typo is reported before anything is imported
RELATIONSHIP_PKS = [(value, parse_pk(value)) for value in settings["pks"]]
RELATIONSHIP_FKS = [
    (value, parse_fk(value)) for value in settings["fks"] if value != "auto"
]
RELATIONSHIP_AUTO = "auto" in settings["fks"]
RELATIONSHIPS = bool(RELATIONSHIP_PKS or RELATIONSHIP_FKS or RELATIONSHIP_AUTO)


# ?label=table.column: the column shown for that table's rows wherever they
# are linked to - Datasette's label_column, which it otherwise guesses from
# a unique text column, a column called name or title, or the one column
# that is not the id. Checked against the data database once it is imported.
def parse_label(value):
    "?label=people.full_name -> (table, column)"
    table, dot, column = value.partition(".")
    if not (table and dot and column):
        raise ValueError("?label={}: expected table.column".format(value))
    return table, column


LABELS = [(value, parse_label(value)) for value in settings["labels"]]


def check_labels(db):
    for value, (table, column) in LABELS:
        if not db[table].exists():
            raise ValueError("?label={}: no table called {}".format(value, table))
        if column not in db[table].columns_dict:
            raise ValueError(
                "?label={}: {} has no column called {}".format(value, table, column)
            )


def apply_relationships(db):
    """The ?pk= parameters, then ?fk=, then ?fk=auto, then an index on every
    foreign key column: Datasette only shows some relationships through an
    indexed column. Raises ValueError naming the parameter at fault."""
    for value, (table, columns) in RELATIONSHIP_PKS:
        set_primary_key(db, table, columns, "?pk=" + value)
    for value, (table, column, other_table, other_column) in RELATIONSHIP_FKS:
        add_foreign_key(db, table, column, other_table, other_column, "?fk=" + value)
    if RELATIONSHIP_AUTO:
        pks, fks = auto_relationships(db)
        for table, columns in pks:
            set_primary_key(db, table, columns, "?fk=auto")
        for table, column, other_table, other_column in fks:
            add_foreign_key(db, table, column, other_table, other_column, "?fk=auto")
    db.index_foreign_keys()


import_sources = [source for source in sources if source[0] in IMPORT_TYPES]
if import_sources or RELATIONSHIPS or LABELS:
    for source_type, urls in import_sources:
        await prepare_import(source_type)
    if not import_sources:
        # Just sqlite-utils, for the ?pk=, ?fk= and ?label= parameters
        await prepare_import("csv")
    import sqlite_utils
    db = sqlite_utils.Database("data.db")
    table_names = table_names_for(sources)
    for source_type, urls in import_sources:
        for index, url in enumerate(urls):
            bit = table_names[(source_type, index)]
            source_bytes = await fetch_bytes(url)
            with step("Importing {} into table {}".format(file_name(url), bit)):
                try:
                    import_rows(db, bit, source_type, url, source_bytes)
                except Exception as ex:
                    if source_type == "repo":
                        raise ValueError("Could not import {}: {}".format(url, ex)) from ex
                    raise
            del source_bytes
    if RELATIONSHIPS:
        with step("Setting up relationships"):
            apply_relationships(db)
    check_labels(db)
    # Datasette opens the file itself
    db.conn.close()
    del db

starting_step = startStep("Starting Datasette")
metadata = {
    "about": "Datasette Lite",
    "about_url": "https://github.com/simonw/datasette-lite"
}
from datasette.utils import parse_metadata
if settings["metadata_url"]:
    content = (await fetch_bytes(settings["metadata_url"])).decode("utf-8")
    metadata = parse_metadata(content)
config = None
if settings["config_url"]:
    content = (await fetch_bytes(settings["config_url"])).decode("utf-8")
    config = parse_metadata(content)

from datasette.app import Datasette
import inspect

def config_from_pairs(pairs, config=None):
    """?s.key=value, the equivalent of datasette -s key value, using
    Datasette's own code for it: a bare setting name such as template_debug
    means settings.template_debug, any other key is a path into the
    configuration, and values that parse as JSON are treated as JSON. The
    pairs are merged into config, as they are on top of a -c file."""
    try:
        import click
        from datasette.cli import Setting
        from datasette.utils import pairs_to_nested_config, deep_dict_update
    except ImportError:
        raise ValueError(
            "?s.{}= requires Datasette 1.0a8 or later - try removing &ref=".format(pairs[0][0])
        )
    converted = []
    for key, value in pairs:
        try:
            converted.append(Setting().convert((key, value), None, None))
        except click.ClickException as ex:
            raise ValueError("?s.{}={}: {}".format(key, value, ex.format_message()))
    return deep_dict_update(config or {}, pairs_to_nested_config(converted))


if settings["config_pairs"]:
    config = config_from_pairs(settings["config_pairs"], config)

if LABELS:
    # label_column is table configuration in Datasette 1.0, metadata before it
    if "config" in inspect.signature(Datasette.__init__).parameters:
        if config is None:
            config = {}
        target = config
    else:
        target = metadata
    tables = target.setdefault("databases", {}).setdefault("data", {}).setdefault("tables", {})
    for value, (table, column) in LABELS:
        tables.setdefault(table, {})["label_column"] = column

def register_datasette_lite_plugin():
    """Datasette Lite's own plugin, which adds "Manage plugins" to the menu
    at the top right of every page. The shell page (shell.js) opens a dialog
    when that link is clicked, and builds it with Datasette's DatasetteModal
    JavaScript API - new in Datasette 1.0a41, so the link is only added to a
    Datasette that ships modal.js. The link goes to the list of installed
    plugins, which is what it shows if the shell does not get the click.
    Returns True if the plugin was registered."""
    import pathlib
    import types
    import datasette
    from datasette import hookimpl
    from datasette.plugins import pm

    if not (pathlib.Path(datasette.__file__).parent / "static" / "modal.js").exists():
        return False
    # A module, as plugins are - Datasette lists them by their __name__
    plugin = types.ModuleType("datasette_lite")

    @hookimpl
    def menu_links(datasette):
        return [{
            "href": datasette.urls.path("/-/plugins") + "#manage-plugins",
            "label": "Manage plugins",
        }]

    plugin.menu_links = menu_links
    pm.register(plugin, name="datasette_lite")
    return True


def register_export_plugin():
    """?export=1 adds an action for downloading a snapshot of a database.
    The datasette-export-database plugin uses a subprocess, which Pyodide
    cannot start. SQLite's backup API works in the worker itself."""
    from contextlib import closing
    from datetime import datetime, timezone
    import tempfile
    import types
    from urllib.parse import quote
    from datasette import hookimpl, NotFound
    from datasette.plugins import pm
    from datasette.utils import tilde_decode
    from datasette.utils.asgi import asgi_send_file
    from jinja2.filters import do_filesizeformat

    async def can_export(datasette, db, actor):
        if not db.path or db.name == "_internal" or not datasette.setting("allow_download"):
            return False
        if hasattr(datasette, "allowed"):
            from datasette.resources import DatabaseResource
            return await datasette.allowed(
                actor=actor, action="view-database-download", resource=DatabaseResource(db.name)
            )
        # Datasette 0.x
        visible, _ = await datasette.check_visibility(actor, permissions=[
            ("view-database-download", db.name), ("view-database", db.name), "view-instance",
        ])
        return visible

    @hookimpl
    async def database_actions(datasette, database, actor):
        db = datasette.get_database(database)
        if await can_export(datasette, db, actor):
            return [{
                "href": datasette.urls.database(database) + "/-/lite-export-database",
                "label": "Export this database",
                "description": "Download a SQLite snapshot including your changes ({})".format(
                    do_filesizeformat(db.size)
                ),
            }]

    async def export_database(datasette, request, send):
        try:
            db = datasette.get_database(route=tilde_decode(request.url_vars["database"]))
        except KeyError:
            raise NotFound("Database not found")
        if not await can_export(datasette, db, request.actor):
            raise NotFound("Database cannot be exported")

        # Take a consistent copy, including changes still in the WAL. Keep it
        # separate from the live database while the browser downloads it.
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "snapshot.db")

            def snapshot(conn):
                with closing(sqlite3.connect(path)) as target:
                    conn.backup(target)

            await db.execute_fn(snapshot)
            filename = "{}-{:%Y-%m-%d-%H-%M}.db".format(db.name, datetime.now(timezone.utc))
            disposition = "attachment; filename*=UTF-8''" + quote(filename, safe="")
            await asgi_send_file(
                send, path, content_type="application/vnd.sqlite3", chunk_size=65536,
                headers={"content-disposition": disposition},
            )

    @hookimpl
    def register_routes():
        return [(r"^/(?P<database>[^/]+)/-/lite-export-database$", export_database)]

    plugin = types.ModuleType("datasette_lite_export")
    plugin.database_actions = database_actions
    plugin.register_routes = register_routes
    pm.register(plugin, name="datasette_lite_export")


if settings["export"]:
    register_export_plugin()

datasette_kwargs = {}
if register_datasette_lite_plugin():
    # Manage plugins creates a new Datasette on each in-place change. Give
    # them the same internal database so saved labels survive. /tmp is
    # private to this worker and separate from the files loaded by ?url=.
    datasette_kwargs["internal"] = "/tmp/datasette-lite-internal.db"
if config is not None:
    if "config" not in inspect.signature(Datasette.__init__).parameters:
        raise ValueError(
            "?config= requires Datasette 1.0a8 or later - try removing &ref="
        )
    if isinstance(config.get("settings"), dict):
        # These are controlled by Datasette Lite itself
        for key in ("base_url", "num_sql_threads"):
            config["settings"].pop(key, None)
    datasette_kwargs["config"] = config

async def make_datasette(previous=None, previous_bridge=None):
    """Create a Datasette and the bridge that requests are sent to it
    through. With a previous Datasette this is its replacement, serving the
    same database files - see change_plugins() - which keeps its signing
    secret and its cookies, so that whoever was signed in still is."""
    kwargs = dict(datasette_kwargs)
    if previous is not None:
        kwargs["secret"] = previous._secret
    datasette = Datasette(names, settings={
        # Keep every URL Datasette generates inside the service worker's scope
        "base_url": settings["base_url"],
        # Pyodide has no threads: run SQLite queries inline on the event loop
        "num_sql_threads": 0,
    }, metadata=metadata, memory=settings["memory"], **kwargs)
    await datasette.invoke_startup()
    new_bridge = ASGIBridge(datasette_base_url_fixes(datasette.app(), settings["base_url"]))
    if previous_bridge is not None:
        new_bridge.cookies = previous_bridge.cookies
    await new_bridge.startup()
    if settings["root"]:
        # The equivalent of "datasette --root": enable the root actor
        datasette.root_enabled = True
        if previous is None:
            # Sign in by visiting the one-time token URL, so the ds_actor
            # cookie lands in the bridge's cookie jar - exactly as it would
            # in a real browser.
            import secrets
            datasette._root_token = secrets.token_hex(32)
            _response = await new_bridge.handle(
                "GET", settings["base_url"] + "-/auth-token",
                "token=" + datasette._root_token, [], b"",
                host="localhost",
            )
            if "ds_actor" not in new_bridge.cookies.as_dict():
                raise ValueError("Could not sign in as root: HTTP {}".format(_response["status"]))
    return datasette, new_bridge


ds, bridge = await make_datasette()


# --- Changing the plugins of a running Datasette --------------------------------
#
# The Manage plugins dialog changes the ?install= values. Where it can that
# is done here, in the Python that is already running: a new plugin is
# installed and registered, one that was removed is unregistered, and a new
# Datasette is created over the same database files. Nothing is downloaded
# again, and changes made to the data are kept. What cannot be done this way
# is anything that would replace code that has already been imported -
# another version of a plugin, say. Then the shell starts everything again
# in a new worker instead.

class NeedsRestart(Exception):
    "This change cannot be made to a Python that is already running"


# Plugins that are installed but not in use: entry point name -> plugin
unregistered_plugins = {}


def is_installed(name):
    try:
        importlib.metadata.version(name)
        return True
    except importlib.metadata.PackageNotFoundError:
        return False


def packages_needed_by(roots):
    "The normalized names of these packages and of everything they require"
    if Requirement is None:
        raise NeedsRestart()
    installed = {
        normalize_name(dist.metadata["Name"]): dist
        for dist in importlib.metadata.distributions()
    }
    needed = set()
    stack = list(roots)
    while stack:
        name = stack.pop()
        if name in needed or name not in installed:
            continue
        needed.add(name)
        for line in installed[name].requires or []:
            requirement = Requirement(line)
            if requirement.marker and not requirement.marker.evaluate({"extra": ""}):
                continue
            stack.append(normalize_name(requirement.name))
    return needed


def sync_plugins(roots):
    """Register with Datasette the plugins that these packages provide,
    themselves or through what they require - datasette-cluster-map needs
    the datasette-leaflet plugin - and unregister every other plugin that
    was installed with ?install=. A plugin is a "datasette" entry point of
    an installed package, as it is when Datasette loads them itself."""
    from datasette.plugins import pm
    needed = packages_needed_by(roots)
    for dist in importlib.metadata.distributions():
        wanted = normalize_name(dist.metadata["Name"]) in needed
        for entry_point in dist.entry_points:
            if entry_point.group != "datasette":
                continue
            plugin = pm.get_plugin(entry_point.name)
            if wanted and plugin is None:
                plugin = unregistered_plugins.pop(entry_point.name, None)
                if plugin is not None:
                    pm.register(plugin, name=entry_point.name)
                    continue
                plugin = entry_point.load()
                pm.register(plugin, name=entry_point.name)
                try:
                    # How Datasette knows the plugin's name and version
                    from pluggy._manager import DistFacade
                    pm._plugin_distinfo.append((plugin, DistFacade(dist)))
                except Exception:
                    pass
            elif plugin is not None and not wanted:
                pm.unregister(plugin)
                unregistered_plugins[entry_point.name] = plugin


async def change_plugins(installs_json):
    """Make the running Datasette one with these ?install= values, a list in
    the format of settings["installs"]. Returns "ok", or "restart" if the
    change cannot be made here. If it fails, with "restart" or with an
    exception, Datasette carries on with the plugins it had."""
    global ds, bridge, active_installs
    installs = json.loads(installs_json)
    try:
        wanted = {}
        added = False
        for install in installs:
            requirement = install["requirement"]
            if requirement not in known_installs:
                # Not something that is already installed: neither another
                # version of it, nor code that has already been imported
                if install["source_url"]:
                    name = normalize_name(install["repo"].split("@")[0].split("/")[-1])
                else:
                    name = requirement_name(requirement)
                if name is None or is_installed(name):
                    raise NeedsRestart()
                try:
                    known_installs[requirement] = await install_plugin(install, in_place=True)
                except ValueError as ex:
                    if "already installed" in str(ex):
                        raise NeedsRestart()
                    raise
                added = True
            wanted[requirement] = known_installs[requirement]
        if None in wanted.values():
            raise NeedsRestart()
        importlib.invalidate_caches()
        if added:
            await install_missing_requirements()
        sync_plugins(set(wanted.values()))
        with step("Restarting Datasette"):
            new_ds, new_bridge = await make_datasette(ds, bridge)
    except BaseException as ex:
        try:
            sync_plugins(set(active_installs.values()))
        except Exception:
            pass
        if isinstance(ex, NeedsRestart):
            return "restart"
        raise
    previous = ds
    ds, bridge, active_installs = new_ds, new_bridge, wanted
    try:
        previous.close()  # Includes the old connections to the internal database
    except Exception:
        pass
    return "ok"


finishStep(starting_step)
`;
// PYTHON-END startup

const HANDLE_PY = String.raw`
import json
from urllib.parse import unquote
from js import Object
from pyodide.ffi import to_js


# Responses that are being streamed, so cancel_request() can find them
streams = {}


async def handle_request(
    request_id, method, raw_path, query, headers_json, body_buf, scheme, host, port,
    streaming, on_start, on_chunk,
):
    headers = json.loads(headers_json)
    body = b"" if body_buf is None else body_buf.to_py().tobytes()
    stream = None
    if streaming:
        stream = ResponseStream(
            lambda status, response_headers: on_start(status, json.dumps(response_headers)),
            lambda chunk: on_chunk(to_js(chunk)),
        )
        streams[request_id] = stream
    try:
        resp = await bridge.handle(
            method, unquote(raw_path), query, headers, body,
            scheme=scheme, host=host, port=int(port), raw_path=raw_path,
            stream=stream,
        )
    finally:
        streams.pop(request_id, None)
    return to_js(
        {
            "status": resp["status"],
            "headers": resp["headers"],
            "body": resp["body"],
            "streamed": bool(resp.get("streamed")),
        },
        dict_converter=Object.fromEntries,
    )


def cancel_request(request_id):
    stream = streams.get(request_id)
    if stream is not None:
        stream.disconnect()
`;

// PYTHON-BEGIN load
const LOAD_PY = String.raw`
# --- Loading more data --------------------------------------------------------
#
# The "Load CSV" etc buttons add a file to the Datasette that is already
# running, rather than reloading the page with one more ?csv= in its URL.
# The page adds that to its URL afterwards, so what is loaded here has to be
# exactly what loading that URL from scratch would produce: the same database
# and table names. Where it would not be, these return None and the page
# reloads instead.
import os
from datasette.database import Database

SOURCE_ORDER = ("repo", "csv", "sql", "json", "parquet")
# fixtures.db and content.db, when nothing in the page's URL said what to load
default_files = list(settings["default_files"])


def sources_with(sources, source_type, url):
    "sources with one more URL, in the order startup would have them"
    by_type = {kind: list(urls) for kind, urls in sources}
    by_type.setdefault(source_type, []).append(url)
    return [[kind, by_type[kind]] for kind in SOURCE_ORDER if kind in by_type]


def remove_default_databases():
    """A URL that says what to load does not get the default databases, so
    they go as soon as something is loaded here."""
    for name in default_files:
        for database in list(ds.databases.values()):
            if database.path == name:
                ds.remove_database(database.name)
                if hasattr(database, "close"):
                    database.close()
        if name in names:
            names.remove(name)
        if os.path.exists(name):
            os.remove(name)
    del default_files[:]


def database_for_file(name):
    for database in ds.databases.values():
        if database.path == name:
            return database
    return None


def move_data_database_last():
    # data.db comes after the ?url= databases when a page loads
    data = database_for_file("data.db")
    if data is not None:
        databases = ds.databases.copy()
        databases[data.name] = databases.pop(data.name)
        ds.databases = databases


async def refresh_catalog():
    """Datasette 1.0 lists databases and tables from a catalog that it brings
    up to date at most once a second: do it now, so that the page shown next
    has what was just loaded."""
    refresh = getattr(ds, "refresh_schemas", None)
    if refresh is None:
        return
    if "force" in inspect.signature(refresh).parameters:
        await refresh(force=True)
    else:
        await refresh()


async def load_database(name, url):
    """Add the SQLite database at url, saved as the file called name.
    Returns the path of its page, or None if the page has to reload."""
    if os.path.exists(name) and name not in default_files:
        return None
    content = await fetch_bytes(url)
    remove_default_databases()
    with open(name, "wb") as fp:
        fp.write(content)
    del content
    database = ds.add_database(Database(ds, name, is_mutable=True))
    names.append(name)
    if "data.db" in names:
        names.remove("data.db")
        names.append("data.db")
    move_data_database_last()
    await refresh_catalog()
    return ds.urls.database(database.name)


async def load_source(source_type, url):
    """Run the SQL file at url against data.db, or import the CSV, JSON or
    Parquet file there into a table of it. Returns the path of the page to
    show, or None if the page has to reload."""
    global sources
    new_sources = sources_with(sources, source_type, url)
    table = None
    if source_type in IMPORT_TYPES:
        old_tables = table_names_for(sources)
        new_tables = table_names_for(new_sources)
        if any(new_tables[key] != old_table for key, old_table in old_tables.items()):
            # Loading the new URL would give a table already here another name
            return None
        table = new_tables[(source_type, len(dict(new_sources)[source_type]) - 1)]
        await prepare_import(source_type)
    source_bytes = await fetch_bytes(url)
    data = database_for_file("data.db")
    if data is None:
        sqlite3.connect("data.db").execute("vacuum")
        data = ds.add_database(Database(ds, "data.db", is_mutable=True))
        names.append("data.db")

    # Through Datasette's own connection for writing to the database
    if table is None:
        sql = source_bytes.decode("utf-8")
        with step("Running SQL from " + file_name(url)):
            await data.execute_write_fn(lambda conn: conn.executescript(sql), block=True)
        path = ds.urls.database(data.name)
    else:
        import sqlite_utils

        def write(conn):
            db = sqlite_utils.Database(conn)
            existed = db[table].exists()
            try:
                import_rows(db, table, source_type, url, source_bytes)
            except Exception:
                if not existed:
                    # Do not leave half a table behind
                    try:
                        conn.rollback()
                        db[table].drop(ignore=True)
                    except Exception:
                        pass
                raise
            if RELATIONSHIPS:
                # The page's ?pk= and ?fk= may apply to the new table too. The
                # file has loaded, so a problem here is not a failed load.
                try:
                    apply_relationships(db)
                except ValueError as ex:
                    print("Relationships not applied after loading {}: {}".format(
                        file_name(url), ex
                    ))

        with step("Importing {} into table {}".format(file_name(url), table)):
            await data.execute_write_fn(write, block=True)
        path = ds.urls.table(data.name, table)
    sources = new_sources
    remove_default_databases()
    await refresh_catalog()
    return path
`;
// PYTHON-END load

// What the running Datasette has loaded, for loadMore()
let loadedSqliteUrls = [];
let loadedDatabaseFiles = [];

// ?install= is something for micropip to install - the name of a package
// on PyPI, usually - or a GitHub repository to run a plugin from the source
// of. HEAD is the repository's default branch.
function parseInstalls(installUrls) {
  return (installUrls || []).filter(Boolean).map(requirement => {
    if (isOtherGithubUrl(requirement)) {
      throw new Error(
        `?install=${requirement} is not the URL of a GitHub repository or of a wheel. ` +
        `To install a plugin from its repository use ?install=owner/repo, ` +
        `?install=owner/repo@ref or the URL of the repository, or of a branch, ` +
        `tag, commit or pull request in it`
      );
    }
    const source = githubSource(requirement);
    return {
      requirement,
      // What the loading screen calls it: owner/repo or owner/repo@ref
      repo: source && source.repo + (source.ref ? "@" + source.ref : ""),
      ref: source && source.ref,
      source_url: source ? `${GITHUB_ZIP_PROXY}/${source.repo}/${source.ref || "HEAD"}` : null,
    };
  });
}

async function startDatasette(settings) {
  let toLoad = [];
  let sources = [];
  const repos = settings.repos || [];
  // Which version of Datasette to install? By default the most recent release
  // of any kind, alphas and betas included. ?ref=stable is the most recent
  // stable release, ?ref=1.0a11 (or any version number) is that exact release.
  // ?ref=pre is what the default used to be called, and still works.
  // Anything else - ?ref=main, another branch, a tag that is not a version
  // number, a commit SHA - is run from its source on GitHub.
  let datasetteToInstall = 'datasette';
  let datasetteSourceUrl = null;
  let pre = true;
  if (settings.ref == 'stable') {
    pre = false;
  } else if (settings.ref && settings.ref != 'pre') {
    if (isVersionNumber(settings.ref)) {
      datasetteToInstall = `datasette==${settings.ref}`;
      pre = false;
    } else if (isGitRef(settings.ref)) {
      // Development code needs the preview releases of plugins, as the
      // default does
      datasetteSourceUrl = `${GITHUB_ZIP_PROXY}/${DATASETTE_REPO}/${settings.ref}`;
    } else {
      throw new Error(
        `?ref=${settings.ref} is not a version number, branch, tag or commit`
      );
    }
  }
  // ?sqlite=3.54.1 - find the wheel for it while Pyodide loads. A value that
  // is not a version number fails here, before anything is downloaded.
  let sqliteWheelUrl = null;
  if (settings.sqlite) {
    if (!isSqliteVersion(settings.sqlite)) {
      throw sqliteVersionError(settings.sqlite);
    }
    sqliteWheelUrl = findSqliteWheelUrl(
      settings.sqlite, SQLITE_WHEELS_URL, PYODIDE_PYTHON_TAG, PYODIDE_PLATFORM_TAG
    );
  }
  const installs = parseInstalls(settings.installUrls);
  const sqliteUrls = (settings.sqliteUrls || []).filter(Boolean);
  if (sqliteUrls.length) {
    loadedSqliteUrls = sqliteUrls;
    loadedDatabaseFiles = databaseFiles(sqliteUrls);
    toLoad.push(...loadedDatabaseFiles);
  }
  ['csv', 'sql', 'json', 'parquet'].forEach(sourceType => {
    const urls = (settings[`${sourceType}Urls`] || []).filter(Boolean);
    if (urls.length) {
      sources.push([sourceType, urls]);
    }
  });
  // ?data=1 requests the same file used for imports, even without any sources.
  const needsData = settings.data || sources.length || repos.length;
  if (needsData && !toLoad.some(([name]) => name === "data.db")) {
    toLoad.push(["data.db", null]);
  }
  const shouldLoadDefaults = !toLoad.length && !settings.memory;
  if (shouldLoadDefaults) {
    toLoad.push(["fixtures.db", "https://latest.datasette.io/fixtures.db"]);
    toLoad.push(["content.db", "https://datasette-io-files.s3.amazonaws.com/content.db"]);
  }
  // Start every download now, alongside Pyodide. None of them needs Python,
  // and waiting for them is most of what a first visit spends its time on.
  [
    ...toLoad.map(([name, url]) => url),
    datasetteSourceUrl,
    ...installs.map(install => install.source_url),
    ...sources.flatMap(([sourceType, urls]) => urls),
    settings.metadataUrl,
    settings.configUrl,
  ].forEach(prefetch);
  // "pyodide" is the step the loading screen starts out showing
  const loadingPyodide = (async () => {
    const { loadPyodide } = await import(PYODIDE_URL + "pyodide.mjs");
    return loadPyodide({
      indexURL: PYODIDE_URL,
      fullStdLib: true
    });
  })();
  // Look up repositories and SQLite wheels while Pyodide loads.
  const loadingRepos = Promise.all(repos.map(githubRepoFiles));
  let repoFiles;
  [self.pyodide, sqliteWheelUrl, repoFiles] = await Promise.all([
    loadingPyodide, sqliteWheelUrl, loadingRepos
  ]);
  if (repoFiles.length) {
    sources.unshift(["repo", repoFiles.flat()]);
  }
  finishStep("pyodide");
  // One call, so the packages download together. setuptools is for
  // pkg_resources. What Pyodide reports as it loads them goes to the console.
  const packagesStep = startStep("Loading micropip and setuptools");
  await pyodide.loadPackage(['micropip', 'setuptools'], {
    messageCallback: (line) => console.log({line}),
  });
  finishStep(packagesStep);
  // Values are passed as data, never interpolated into Python source
  pyodide.globals.set("settings_json", JSON.stringify({
    to_load: toLoad,
    default_files: shouldLoadDefaults ? toLoad.map(([name]) => name) : [],
    sources,
    datasette_to_install: datasetteToInstall,
    datasette_source_url: datasetteSourceUrl,
    datasette_source_ref: datasetteSourceUrl ? settings.ref : null,
    pre,
    sqlite_version: sqliteWheelUrl ? settings.sqlite : null,
    sqlite_wheel_url: sqliteWheelUrl,
    wheel_index: new URL("wheels", self.location.href).href,
    installs,
    metadata_url: settings.metadataUrl || null,
    config_url: settings.configUrl || null,
    config_pairs: settings.configPairs || [],
    pks: settings.pks || [],
    fks: settings.fks || [],
    labels: settings.labels || [],
    memory: !!settings.memory,
    export: !!settings.export,
    root: !!settings.root,
    base_url: settings.baseUrl,
  }));
  await pyodide.runPythonAsync(BRIDGE_PY);
  await pyodide.runPythonAsync(STARTUP_PY);
  await pyodide.runPythonAsync(HANDLE_PY);
  await pyodide.runPythonAsync(LOAD_PY);
  self.pyHandleRequest = pyodide.globals.get("handle_request");
  self.pyCancelRequest = pyodide.globals.get("cancel_request");
  self.pyLoadDatabase = pyodide.globals.get("load_database");
  self.pyLoadSource = pyodide.globals.get("load_source");
  self.pyChangePlugins = pyodide.globals.get("change_plugins");
}

// Loads one more file into the Datasette that is running - the "Load CSV" etc
// buttons. param is the URL parameter that loads that type of file when the
// page loads: url, csv, json, parquet or sql. Resolves to {path}, the page to
// show, or to {reload: true} if this can only be done by loading the page
// again with the file in its URL - see LOAD_PY.
async function loadMore(param, url) {
  let path;
  if (param == 'url') {
    const urls = [...loadedSqliteUrls, url];
    const files = databaseFiles(urls);
    // Another URL can change the names given to the ones before it
    if (loadedDatabaseFiles.some(([name], index) => files[index][0] != name)) {
      return {reload: true};
    }
    path = await self.pyLoadDatabase(files[files.length - 1][0], url);
    if (path) {
      loadedSqliteUrls = urls;
      loadedDatabaseFiles = files;
    }
  } else if (['csv', 'json', 'parquet', 'sql'].includes(param)) {
    path = await self.pyLoadSource(param, url);
  } else {
    throw new Error("Cannot load " + param);
  }
  return path ? {path} : {reload: true};
}

// Answers one request. A response that Datasette sends in a single piece is
// returned whole. One sent in several pieces - server-sent events, a CSV
// export - is posted to the shell as it is produced, provided the request
// said it can take that (msg.stream): a "response-start" message, then
// "response-chunk" messages, with "response-end" posted by the caller.
// Returns {streamed: true} in that case, having called onStreamStart() first.
async function handleRequest(msg, onStreamStart) {
  const url = new URL(msg.url);
  const port = url.port
    ? parseInt(url.port, 10)
    : (url.protocol === "https:" ? 443 : 80);
  const onStart = (status, headersJson) => {
    onStreamStart && onStreamStart();
    self.postMessage({
      type: 'response-start', id: msg.id, status, headers: JSON.parse(headersJson)
    });
  };
  const onChunk = (chunk) => {
    // Copy the chunk out of the WASM heap so it can be transferred
    const copy = chunk.slice();
    self.postMessage({type: 'response-chunk', id: msg.id, chunk: copy.buffer}, [copy.buffer]);
  };
  const result = await self.pyHandleRequest(
    msg.id,
    msg.method,
    url.pathname,
    url.search.replace(/^\?/, ""),
    JSON.stringify(msg.headers || []),
    msg.body ? new Uint8Array(msg.body) : new Uint8Array(),
    url.protocol.replace(":", ""),
    url.hostname,
    port,
    !!msg.stream,
    onStart,
    onChunk,
  );
  if (result.streamed) {
    return {streamed: true};
  }
  // Copy the body out of the WASM heap so it can be transferred
  const body = result.body ? result.body.slice() : new Uint8Array();
  return {status: result.status, headers: result.headers, body: body.buffer};
}

let readyPromise = null;

self.onmessage = async (event) => {
  const data = event.data || {};
  if (data.type == 'startup') {
    readyPromise = startDatasette(data);
    try {
      await readyPromise;
      self.postMessage({type: 'ready'});
    } catch (error) {
      self.postMessage({type: 'error', error: error.message});
    }
    return;
  }
  if (data.type == 'request') {
    // Set once the response has started to be streamed to the shell, after
    // which a failure can no longer be reported as a 500
    let streaming = false;
    try {
      await readyPromise;
      const response = await handleRequest(data, () => { streaming = true; });
      if (response.streamed) {
        self.postMessage({type: 'response-end', id: data.id});
      } else {
        self.postMessage({type: 'response', id: data.id, ...response}, [response.body]);
      }
    } catch (error) {
      const message = "Datasette Lite error: " + ((error && error.message) || error);
      if (streaming) {
        self.postMessage({type: 'response-end', id: data.id, error: message});
        return;
      }
      const body = new TextEncoder().encode(message).buffer;
      self.postMessage({
        type: 'response', id: data.id, status: 500,
        headers: [["content-type", "text/plain; charset=utf-8"]], body
      }, [body]);
    }
    return;
  }
  if (data.type == 'load') {
    try {
      await readyPromise;
      self.postMessage({type: 'loaded', id: data.id, ...await loadMore(data.param, data.url)});
    } catch (error) {
      self.postMessage({type: 'loaded', id: data.id, error: (error && error.message) || String(error)});
    }
    return;
  }
  if (data.type == 'plugins') {
    // The Manage plugins dialog: change the ?install= values of the running
    // Datasette. result is "ok", or "restart" if that takes a new worker -
    // see change_plugins()
    try {
      await readyPromise;
      const result = await self.pyChangePlugins(JSON.stringify(parseInstalls(data.installUrls)));
      self.postMessage({type: 'plugins-changed', result});
    } catch (error) {
      self.postMessage({type: 'plugins-changed', error: (error && error.message) || String(error)});
    }
    return;
  }
  if (data.type == 'cancel') {
    // The browser stopped reading a streamed response
    self.pyCancelRequest && self.pyCancelRequest(data.id);
  }
};
