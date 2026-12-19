// Emitted only by --playground. The normal browser build has neither this
// installer nor the wheel index it uses.
import fs from "node:fs/promises";
import path from "node:path";
import { loadWheel } from "./resolve.mjs";

export async function writeOnlineIndex(dist, upstream, cache, version) {
  const dir = path.join(dist, "pyodide");
  const base = `https://cdn.jsdelivr.net/pyodide/v${version}/full/`;
  const { file_name: file, sha256 } = upstream.packages.micropip;
  await fs.writeFile(path.join(dir, file), await loadWheel({ file, sha256, url: base + file }, cache));
  // micropip can ask Pyodide for compiled dependencies. Preserve the upstream
  // hashes and point those entries at this exact Pyodide release.
  const lock = structuredClone(upstream);
  for (const [name, pkg] of Object.entries(lock.packages)) {
    if (name !== "micropip") pkg.file_name = base + pkg.file_name;
  }
  await fs.writeFile(path.join(dir, "pyodide-lock.json"), JSON.stringify(lock));
}

export async function writeOnlineInstaller(dist) {
  await fs.writeFile(path.join(dist, "online.js"), "export " + installOnline.toString() + "\n");
}

// This function runs in the browser worker, before Datasette discovers plugins.
async function installOnline(pyodide, requirements, log) {
  log("Installing " + requirements.map(({ name }) => name).join(", "));
  await pyodide.loadPackage("micropip");
  pyodide.globals.set("_lite_installs", JSON.stringify(requirements));
  return JSON.parse(await pyodide.runPythonAsync(`
import hashlib
import json
import micropip
import re
from importlib.metadata import distribution
from pathlib import Path
from pyodide.http import pyfetch
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urlsplit

async def install_plugin(item):
    name, spec = item["name"], item["requirement"]
    with TemporaryDirectory() as tmp:
        url = urlsplit(spec)
        if url.scheme:
            # Stage direct wheels so query strings never become part of the
            # install log or package metadata. micropip ignores URL fragments.
            if url.fragment and not re.fullmatch("sha256=[a-fA-F0-9]{64}", url.fragment):
                raise ValueError(f"Expected a #sha256= digest for {name}")
            response = await pyfetch(spec, credentials="omit")
            if not response.ok:
                raise ValueError(f"Could not load {name} (HTTP {response.status})")
            data = await response.bytes()
            if url.fragment and hashlib.sha256(data).hexdigest() != url.fragment[7:].lower():
                raise ValueError(f"SHA-256 mismatch for {name}")
            wheel = Path(tmp) / unquote(url.path.split("/")[-1])
            wheel.write_bytes(data)
            spec = "emfs:" + str(wheel)
        await micropip.install(spec, pre=True, credentials="omit")

    dist = distribution(name)
    if not dist.entry_points.select(group="datasette"):
        raise ValueError(f"{name} is not a Datasette plugin")
    return dist.version

json.dumps({item["name"]: await install_plugin(item) for item in json.loads(globals().pop("_lite_installs"))})
`));
}
