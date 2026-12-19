export interface Manifest {
  datasette: string;
  pyodide: string;
  python: string;
  sqlite: string;
  plugins: string[];
  optionalPlugins: Record<string, Array<{ version: string; file: string; sha256: string; url: string }>>;
  playground: boolean;
  archive: { file: string; size: number; sha256: string; dynlibs: Array<{ path: string; global: boolean }> };
  packages: Record<string, string>;
}

export type Bytes = ArrayBuffer | ArrayBufferView;

export interface DatabaseSource {
  url?: string;
  file?: Blob;
  data?: Bytes;
  /** What Datasette calls the database. Defaults to the file name. */
  name?: string;
  /** Include this HTTP(S) source URL in sources-changed events. */
  shareable?: boolean;
}

export interface ImportSource {
  url?: string;
  file?: Blob;
  text?: string;
  data?: Bytes;
  /** Defaults to the file name, or "table". */
  table?: string;
  /** Defaults to "data". */
  database?: string;
  delimiter?: string;
  textOnly?: boolean;
  shareable?: boolean;
}

export interface DatasetteLiteOptions {
  databases?: Array<string | Blob | DatabaseSource>;
  csv?: Array<string | Blob | ImportSource>;
  tsv?: Array<string | Blob | ImportSource>;
  json?: Array<string | Blob | ImportSource>;
  memory?: boolean;
  /** Register the service worker so appUrl() can be shown in an iframe. */
  ui?: boolean;
  /** Where the package's dist/ directory is served. Defaults to next to the module. */
  assets?: string | URL;
  /** A same-origin script importing sw.js when the package is on a CDN. */
  serviceWorker?: string | URL;
  path?: string;
  /** Space-separated plugin names, exact == pins or wheel URLs. Read at startup. */
  install?: string;
  /** Space-separated parts of Datasette to hide: header, footer. */
  hide?: string;
  /** Trusted stylesheet for the Datasette document inside the frame. */
  css?: string;
  drop?: boolean;
}

export type AddItem =
  | ({ type: "database" } & DatabaseSource)
  | ({ type: "csv" | "json" | "tsv" } & ImportSource);
export type FileOptions = {
  type?: AddItem["type"];
  name?: string;
  table?: string;
  database?: string;
  delimiter?: string;
  textOnly?: boolean;
};
export type Added = { database: string; table: string | null };
export type Source = Partial<Added> & { type: AddItem["type"]; url?: string };

export interface DatasetteLiteEvents extends HTMLElementEventMap {
  "datasette-ready": CustomEvent<Manifest>;
  "datasette-log": CustomEvent<string>;
  "datasette-navigate": CustomEvent<{ path: string; title: string }>;
  "datasette-sources-changed": CustomEvent<{ sources: Source[] }>;
  "datasette-database-changed": CustomEvent<{ database: string; revision: number }>;
  "datasette-error": CustomEvent<Error>;
}

export class DatasetteLite extends EventTarget {
  static start(options?: DatasetteLiteOptions): Promise<DatasetteLite>;
  constructor(options?: DatasetteLiteOptions);
  readonly ready: Promise<DatasetteLite>;
  readonly manifest: Manifest | null;
  readonly baseUrl: string;
  readonly sources: Source[];
  appUrl(path?: string): string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  query<Row = Record<string, unknown>>(
    sql: string,
    options?: { database?: string; params?: Record<string, string> },
  ): Promise<Row[]>;
  add(item: AddItem): Promise<Added>;
  addFile(file: File, options?: FileOptions): Promise<Added>;
  readDatabase(name: string): Promise<Uint8Array>;
  terminate(): void;
}

export class DatasetteLiteElement extends HTMLElement {
  /** API of the connected instance. Cross-origin instances expose a subset. */
  readonly datasette: Pick<DatasetteLite, "manifest" | "query" | "fetch" | "add" | "addFile" | "readDatabase" | "terminate"> | null;
  /** Set before connecting to use these instead of the element's attributes. */
  options: DatasetteLiteOptions | null;
  /** "frame" when Datasette runs in the package's frame.html on another origin. */
  readonly mode: "local" | "frame" | null;
  readonly ready: Promise<DatasetteLiteElement>;
  readonly path: string | null;
  navigate(path: string, options?: { replace?: boolean }): void | Promise<void>;
  fetch: DatasetteLite["fetch"];
  query: DatasetteLite["query"];
  add: DatasetteLite["add"];
  addFile: DatasetteLite["addFile"];
  readDatabase: DatasetteLite["readDatabase"];
  terminate(): void;
  addEventListener<K extends keyof DatasetteLiteEvents>(
    type: K,
    listener: (this: DatasetteLiteElement, event: DatasetteLiteEvents[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
}

declare global {
  interface HTMLElementTagNameMap {
    "datasette-lite": DatasetteLiteElement;
  }
}
