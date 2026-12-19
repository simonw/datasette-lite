// Resolve the whole list before fetching any wheels. The policy comes from
// the worker's build, never from options sent by the page or the CDN frame.
import { MANIFEST, installOnline } from "./python.js";

const canonical = name => name.toLowerCase().replace(/[-_.]+/g, "-");

function parsePlugin(requirement) {
  if (/^https?:\/\//i.test(requirement)) {
    const url = new URL(requirement);
    const filename = decodeURIComponent(url.pathname.split("/").pop());
    // distribution-version(-build)?-python-abi-platform.whl
    const wheel = /^([a-z0-9_][a-z0-9_.]*)-([a-z0-9.!+_]+)-(?:[a-z0-9_.]+-)?[a-z0-9_.]+-[a-z0-9_.]+-[a-z0-9_.]+\.whl$/i.exec(filename);
    if (!wheel || url.username || url.password) throw new Error("Invalid plugin wheel URL");
    return { name: canonical(wheel[1]), version: wheel[2], requirement: url.href, url };
  }
  const match = /^([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?:==([0-9][a-z0-9.!+_-]*))?$/i.exec(requirement);
  if (!match || /\.whl$/i.test(match[1])) throw new Error("Invalid plugin. Use a name, name==version or an HTTP(S) wheel URL.");
  return { name: canonical(match[1]), version: match[2], requirement };
}

export function resolvePlugins(install, indexURL) {
  const requests = new Map();
  for (const token of (install || "").split(/\s+/).filter(Boolean)) {
    const item = parsePlugin(token);
    const { name, version, url } = item;
    const previous = requests.get(name);
    if (previous) {
      if ((previous.version && version && previous.version !== version) ||
          (previous.url && url && previous.url.href !== url.href)) {
        throw new Error("Conflicting plugin requirements for " + name);
      }
      // Keep the most specific request, irrespective of its position.
      if (previous.url || !version) continue;
    }
    requests.set(name, item);
  }
  const plugins = [];
  for (const item of requests.values()) {
    const { name, version, url, requirement } = item;
    if (MANIFEST.plugins.includes(name) && !url && (!version || version === MANIFEST.packages[name])) continue;
    if (installOnline) {
      plugins.push({ name, version, requirement });
      continue;
    }
    const available = MANIFEST.optionalPlugins || {};
    const wheels = Object.hasOwn(available, name) ? available[name] : [];
    const wheel = wheels.find(w => (!version || w.version === version) &&
      (!url || url.href === w.url || url.href === indexURL + w.file));
    if (!wheel) {
      const choices = wheels.map(w => name + "==" + w.version).join(", ");
      throw new Error("Plugin not available in this build: " + (url ? name + " (wheel URL)" : requirement) +
        (choices ? ". Available: " + choices : ""));
    }
    plugins.push({ name, wheel });
  }
  return plugins;
}

export async function loadPlugins(pyodide, plugins, indexURL, readUrl, log) {
  if (!plugins.length) return MANIFEST;
  let versions;
  if (installOnline) {
    versions = await installOnline(pyodide, plugins, log);
  } else {
    // These pure-Python wheels already have their dependencies in the base
    // archive. Even a request by URL uses the local, hash-locked artifact.
    const extractDir = pyodide.runPython("__import__('site').getsitepackages()[0]");
    versions = {};
    for (const { name, wheel } of plugins) {
      log("Loading " + name + " " + wheel.version);
      const bytes = await readUrl(indexURL + wheel.file);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (hex !== wheel.sha256) throw new Error("SHA-256 mismatch for " + name);
      pyodide.unpackArchive(new Uint8Array(bytes), "zip", { extractDir });
      versions[name] = wheel.version;
    }
    pyodide.runPython("__import__('importlib').invalidate_caches()");
  }
  return {
    ...MANIFEST,
    plugins: [...MANIFEST.plugins, ...Object.keys(versions)],
    packages: { ...MANIFEST.packages, ...versions },
  };
}
