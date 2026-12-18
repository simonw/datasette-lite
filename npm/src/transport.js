// Relay ASGI requests and streamed responses between Python and the browser.
export function toBytes(value) {
  if (typeof value == "string") return new TextEncoder().encode(value);
  // Not subclasses: Pyodide does not know what to do with a Node Buffer
  if (value.constructor === Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError("Expected a string, ArrayBuffer or typed array");
}

export function asgiRequests(pyodide, notifyChanges = () => {}) {
  const handleRequest = pyodide.globals.get("handle_request");
  const cancelRequest = pyodide.globals.get("cancel_request");
  let nextRequest = 1;
  return {
    /**
     * One HTTP request through Datasette's ASGI app. Resolves to
     * {status, headers, body}.
     *
     * Pass stream - {onStart(status, headers), onChunk(Uint8Array)} - to be
     * given a response that Datasette sends in several pieces (server-sent
     * events, a streaming CSV export) as it is produced. onStart is then
     * called, followed by onChunk any number of times, and the promise
     * resolves to {streamed: true} when the response is complete. A response
     * sent in one piece is returned as usual, without calling either.
     * stream.id is set straight away: pass it to cancel() to stop reading.
     */
    async request({ method = "GET", url, headers = [], body = null }, stream) {
      const id = nextRequest++;
      if (stream) stream.id = id;
      const parsed = new URL(url, "http://localhost");
      const port = parsed.port ? parseInt(parsed.port, 10) : parsed.protocol == "https:" ? 443 : 80;
      const result = await handleRequest(
        id,
        method,
        parsed.pathname,
        parsed.search.replace(/^\?/, ""),
        JSON.stringify(headers),
        body ? toBytes(body) : new Uint8Array(),
        parsed.protocol.replace(":", ""),
        parsed.hostname,
        port,
        !!stream,
        (status, headersJson) => stream.onStart(status, JSON.parse(headersJson)),
        // Copied out of the WASM heap, so it can be kept and transferred
        (chunk) => stream.onChunk(chunk.slice()),
      );
      notifyChanges();
      if (result.streamed) {
        return { streamed: true };
      }
      // Copy the body out of the WASM heap so it can be transferred
      const bytes = result.body ? result.body.slice() : new Uint8Array();
      return { status: result.status, headers: result.headers, body: bytes.buffer };
    },

    /** Stop a streamed response: Datasette is told the client disconnected */
    cancel(id) {
      cancelRequest(id);
    },
  };
}

export function serveWorker(start, extra = {}) {
  let runtime;
  const streams = new Map();
  const methods = {
    ...extra,
    async start(options) {
      runtime = start(options);
      return [(await runtime).manifest];
    },
    // With stream set, a response Datasette sends in pieces is posted as it is
    // produced: {id, start: {status, headers}}, then {id, chunk} any number of
    // times, then the usual {id, result} - {streamed: true} - or {id, error}.
    async request(request, stream, id) {
      try {
        const response = await (await runtime).request(request, stream && {
          onStart(status, headers) {
            streams.set(id, this.id);
            self.postMessage({ id, start: { status, headers } });
          },
          onChunk(chunk) {
            self.postMessage({ id, chunk: chunk.buffer }, [chunk.buffer]);
          },
        });
        return [response, response.body ? [response.body] : []];
      } finally {
        streams.delete(id);
      }
    },
    // The page stopped reading the streamed response to call number id
    async cancel(id) {
      if (streams.has(id)) (await runtime).cancel(streams.get(id));
      return [null];
    },
  };
  self.onmessage = async (event) => {
    const { id, method, args } = event.data;
    try {
      if (!Object.hasOwn(methods, method)) throw new Error("Unknown worker operation");
      const [result, transfer] = await methods[method](...args, id);
      self.postMessage({ id, result }, transfer || []);
    } catch (error) {
      self.postMessage({ id, error: (error && error.message) || String(error) });
    }
  };
}
