import { Inspector } from "@observablehq/inspector";

// This console intentionally runs user-entered code with access to the page.
// Start outside the module's scope. Keep a closure after a declaration so
// later commands can use its bindings without putting them on window.
function evaluator(element) {
  let compile, last;
  return async (source, console) => {
    // Defer dynamic code until the first command, so a CSP that forbids
    // evaluation does not interfere with the rest of the demo.
    compile ??= new Function("ds", "element", '"use strict"; return __code => eval(__code)')(element, element);
    let expression;
    try {
      // An async function adopts a returned promise. Box the value so only
      // an explicit await in the command unwraps it.
      expression = compile(`(async (_, console) => [(\n${source.replace(/;$/, "")}\n)])`);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      const statements = compile(`(async (_, console, __keep) => {
        ${source}
        ;__keep(__code => eval(__code));
      })`);
      await statements(last, console, next => { compile = next; });
      return [undefined];
    }
    // Run outside the catch: a command that throws must never run twice.
    const result = await expression(last, console);
    last = result[0];
    return result;
  };
}

function resultInspector(node, message = "") {
  // Inspector preserves the expansion state of the previous result. Start
  // with an expanded placeholder so only the outermost level opens.
  const placeholder = node.appendChild(document.createElement("span"));
  placeholder.className = "observablehq--expanded";
  placeholder.textContent = message;
  return new Inspector(node);
}

export function setupRepl(element) {
  const input = document.getElementById("repl-input");
  const output = document.getElementById("repl-output");
  const run = document.getElementById("repl-run");
  const clear = document.getElementById("repl-clear");
  const history = [];
  let position = 0, draft = "";
  let evaluate = evaluator(element);

  function reset() {
    evaluate = evaluator(element);
    output.replaceChildren();
    clear.disabled = true;
    run.disabled = false;
  }

  async function execute() {
    const source = input.value.trim();
    if (!source || run.disabled) return;
    if (source !== history.at(-1)) history.push(source);
    position = history.length;
    draft = input.value = "";
    input.focus();
    run.disabled = true;
    clear.disabled = false;

    const entry = output.appendChild(document.createElement("div"));
    entry.appendChild(document.createElement("code")).textContent = source;
    const result = entry.appendChild(document.createElement("div"));
    const inspector = resultInspector(result, "Running…");
    output.scrollTop = output.scrollHeight;

    // Capture log calls for this command only. Leave the page's console alone.
    const local = Object.create(console);
    local.log = (...args) => {
      const line = entry.insertBefore(document.createElement("div"), result);
      resultInspector(line).fulfilled(args.length === 1 ? args[0] : args);
    };
    try {
      const [value] = await evaluate(source, local);
      inspector.fulfilled(value);
    } catch (error) {
      inspector.rejected(error);
    } finally {
      if (entry.isConnected) {
        run.disabled = false;
        // A long result should open at its first row.
        output.scrollTop = entry.offsetTop;
      }
    }
  }

  run.addEventListener("click", execute);
  clear.addEventListener("click", () => {
    reset();
    input.focus({ preventScroll: true });
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing || event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      execute();
      return;
    }
    // Leave arrow keys alone within a multi-line command.
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const up = event.key === "ArrowUp";
    const lines = up ? input.value.slice(0, input.selectionStart) : input.value.slice(input.selectionEnd);
    if (lines.includes("\n")) return;
    const next = position + (up ? -1 : 1);
    if (next < 0 || next > history.length) return;
    event.preventDefault();
    if (position === history.length) draft = input.value;
    position = next;
    input.value = history[position] ?? draft;
    input.setSelectionRange(input.value.length, input.value.length);
  });
  return reset;
}
