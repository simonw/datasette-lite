export { inlineEditor, fileScript } from "./inline-data.js";

// The published package includes both the sample database and optional wheels.
const cdn = `https://unpkg.com/datasette-lite@${__UNPKG_VERSION__}/dist/`;
const wheels = new URL("./pyodide/", document.baseURI).href;

export const workerSource = `importScripts("${cdn}sw.js");\n`;

export function embedHTML(element, install, sources) {
  // Use the browser's HTML serializer to quote CSS, filters and other values.
  const example = element.cloneNode(false);
  for (const data of element.querySelectorAll(':scope > script[data-table]')) {
    if (!["text/csv", "text/tab-separated-values", "application/json"].includes(data.type)) continue;
    const copy = data.cloneNode(false);
    const source = data.textContent.trim();
    const text = data.type === "application/json" ? source.replaceAll("<", "\\u003c") : source;
    copy.textContent = "\n" + text + "\n  ";
    example.append("\n  ", copy, "\n");
  }
  example.removeAttribute("id");
  example.removeAttribute("style"); // The live preview's measured height.
  if (element.path) example.setAttribute("path", element.path);
  if (install) {
    const plugins = install.split(" ").map(spec =>
      spec.startsWith(wheels) ? cdn + "pyodide/" + spec.slice(wheels.length) : spec);
    example.setAttribute("install", plugins.join(" "));
  } else {
    example.removeAttribute("install");
  }

  // Only explicitly shareable sources have URLs. For local files, use
  // relative paths based on the database or table that Datasette created.
  if (element.hasAttribute("src")) example.setAttribute("src", cdn + "demo.db");
  for (const { type, filename, url } of sources) {
    const attribute = type === "database" ? "src" : type;
    const file = "./" + encodeURIComponent(filename);
    const previous = example.getAttribute(attribute);
    example.setAttribute(attribute, [previous, url || file].filter(Boolean).join(" "));
  }

  // A cross-origin iframe cannot measure its document for the host.
  if (element.hasAttribute("autoheight")) example.setAttribute("service-worker", "/datasette-lite/sw.js");
  const script = document.createElement("script");
  script.type = "module";
  script.src = cdn + "datasette-lite.js";
  return script.outerHTML + "\n" + example.outerHTML;
}
