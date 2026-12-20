// The live element's attributes and inline script also supply the embed HTML.
export function setupSources(element, { updateEmbed, show, restart }) {
  const $ = id => document.getElementById(id);
  const script = element.querySelector('script[type="text/csv"]');
  const table = $("csv-table");
  const csv = $("csv-data");
  const urls = [];
  table.value = script.dataset.table;
  csv.value = script.textContent.trim();

  function editCSV() {
    const name = table.value.trim();
    const text = csv.value.trim();
    let message = "";
    if (!name || !text) message = "Enter a table name and CSV data.";
    if (/<\/script\b|<!--/i.test(text)) {
      message = "Remove the HTML marker before embedding this CSV in a script tag.";
    }
    $("csv-error").textContent = message;
    $("apply-csv").disabled = !!message;
    if (message) return;
    script.dataset.table = name;
    script.textContent = text;
    updateEmbed();
  }
  $("inline-csv").addEventListener("input", editCSV);
  $("apply-csv").addEventListener("click", () => restart(script.dataset.table));
  $("embed-csv").addEventListener("change", event => {
    const enabled = event.target.checked;
    $("inline-csv").hidden = !enabled;
    if (enabled) element.append(script);
    else script.remove();
    restart(enabled ? script.dataset.table : null);
  });

  const input = $("data-url");
  const format = $("url-type");
  const status = $("url-status");
  input.addEventListener("input", () => {
    status.textContent = "";
    const path = input.value.split(/[?#]/)[0];
    if (/\.csv$/i.test(path)) format.value = "csv";
    if (/\.(json|jsonl|ndjson)$/i.test(path)) format.value = "json";
  });

  function sync(type) {
    const values = urls.filter(source => source.type === type).map(source => source.url);
    if (values.length) element.setAttribute(type, values.join(" "));
    else element.removeAttribute(type);
    updateEmbed();
  }

  function addRow(source) {
    const { type, url, table } = source;
    const row = document.createElement("li");
    const label = document.createElement("span");
    const address = document.createElement("small");
    address.textContent = address.title = url;
    label.append(table + " · " + type.toUpperCase(), address);
    const remove = document.createElement("button");
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", "Remove " + table);
    remove.addEventListener("click", () => {
      urls.splice(urls.indexOf(source), 1);
      row.remove();
      sync(type);
      restart();
    });
    row.append(label, remove);
    $("url-list").append(row);
    urls.push(source);
    sync(type);
  }

  $("url-form").addEventListener("submit", async event => {
    event.preventDefault();
    const button = $("add-url");
    if (button.disabled) return;
    const url = new URL(input.value);
    const type = format.value;
    status.className = "editor-error";
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
      status.textContent = "Enter a public HTTP or HTTPS URL.";
      return;
    }
    if (urls.some(source => source.url === url.href)) {
      status.textContent = "This URL is already included.";
      return;
    }
    const preview = element.datasette;
    button.disabled = input.disabled = format.disabled = true;
    button.textContent = "Loading…";
    status.textContent = "";
    try {
      // Fetch once from the embedding page so we can distinguish an HTTP
      // response from a browser/network failure before trying to parse it.
      let response;
      try {
        response = await fetch(url);
      } catch {
        status.textContent = "Could not fetch the file. Check the URL and that the server allows cross-origin requests (CORS).";
        return;
      }
      if (!response.ok) throw new Error("Could not load the file (HTTP " + response.status + ").");
      if (response.headers.get("content-type")?.startsWith("text/html")) {
        throw new Error("This URL returned HTML. Use a direct link to the CSV or JSON file.");
      }
      const data = await response.arrayBuffer();
      if (element.datasette !== preview) return;
      const { table } = await element.add({ type, url: url.href, shareable: true, data });
      addRow({ type, url: url.href, table });
      show(table);
      event.target.reset();
    } catch (error) {
      if (element.datasette === preview) status.textContent = error.message.trim().split("\n").at(-1);
    } finally {
      input.disabled = format.disabled = false;
      button.textContent = "Add URL";
      if (element.datasette === preview) button.disabled = false;
    }
  });

  return {
    firstTable: () => script.isConnected ? script.dataset.table : urls[0]?.table,
  };
}
