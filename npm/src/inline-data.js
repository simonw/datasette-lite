// A script in the component is the source for both the preview and the
// generated HTML. Keep unchecked scripts detached so they can be restored.
export function inlineEditor(element, script, update, apply, sample) {
  const editor = document.getElementById("editor-template").content.firstElementChild.cloneNode(true);
  const toggle = editor.querySelector("input[type=checkbox]");
  const fields = editor.querySelector(".editor-fields");
  const table = editor.querySelector("input[type=text]");
  const text = editor.querySelector("textarea");
  const button = editor.querySelector("button");
  const format = script.type === "text/tab-separated-values" ? "TSV" : script.type.split("/")[1].toUpperCase();
  editor.querySelector(".source-label").textContent = sample ? "Load example inline CSV" : "Embed " + format + " · " + script.dataset.table;
  if (sample) toggle.id = "embed-csv";
  editor.querySelector("small code").textContent = script.dataset.database || "data";
  for (const label of editor.querySelectorAll(".format")) label.textContent = format;
  table.value = script.dataset.table;
  text.value = script.textContent.trim();
  const error = editor.querySelector(".editor-error");

  function edit() {
    const name = table.value.trim();
    const content = text.value.trim();
    let message = "";
    if (!name || !content) message = "Enter a table name and " + format + " data.";
    // HTML parses script contents as raw text, including for inert data.
    // JSON can escape '<' without changing its value. CSV and TSV cannot.
    if (format !== "JSON" && /<\/script\b|<!--/i.test(content)) {
      message = "This text cannot be embedded safely in a script tag. Remove the HTML marker first.";
    }
    error.textContent = message;
    button.disabled = !!message;
    if (message) return;
    script.dataset.table = name;
    script.textContent = content;
    update();
  }
  fields.addEventListener("input", edit);
  button.addEventListener("click", () => apply(script));
  toggle.addEventListener("change", () => {
    fields.hidden = !toggle.checked;
    if (toggle.checked) element.append(script);
    else script.remove();
    apply(toggle.checked ? script : null);
  });
  document.getElementById("inline-editors").append(editor);
  return { editor, script };
}

export function fileScript(type, table, text, database) {
  const script = document.createElement("script");
  script.type = type === "json" ? "application/json" : type === "tsv" ? "text/tab-separated-values" : "text/csv";
  script.dataset.table = table;
  if (database !== "data") script.dataset.database = database;
  script.textContent = text;
  return script;
}
