// One listener per page for all instances, even if they register different
// scripts. The service worker takes a page's first reply as its answer.
const sessions = new Map();
const PROTOCOL = 1;

function onServiceWorkerMessage(event) {
  const data = event.data || {};
  const port = event.ports[0];
  if (!port) return;
  const owner = sessions.get(data.session);
  if (data.type === "datasette-lite-owner") {
    port.postMessage({ owner: !!owner, protocol: PROTOCOL });
  } else if (data.type === "datasette-lite-request" && owner) {
    owner._relay(data.request, port, data.stream);
  }
}

export async function registerServiceWorker(script, session, owner) {
  if (!navigator.serviceWorker) {
    throw new Error(
      "Datasette Lite needs a browser with service worker support. " +
      "Service workers are unavailable in some private browsing modes.",
    );
  }
  const url = new URL(script, document.baseURI);
  if (url.origin !== location.origin) {
    throw new Error("Serve the service worker script on the same origin as this page.");
  }
  if (!sessions.size) {
    navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);
    navigator.serviceWorker.startMessages();
  }
  sessions.set(session, owner);
  try {
    const registration = await navigator.serviceWorker.register(url.href, {
      scope: new URL("./", url).pathname,
    });
    // serviceWorker.ready waits for control of the containing page. Only
    // the iframe has to be within the scope of this registration.
    const worker = registration.active || registration.waiting || registration.installing;
    if (!worker || worker.state === "redundant") throw new Error("The service worker failed to install");
    if (worker.state !== "activated") {
      await new Promise((resolve, reject) => {
        function checkState() {
          if (!["activated", "redundant"].includes(worker.state)) return;
          worker.removeEventListener("statechange", checkState);
          if (worker.state === "activated") resolve();
          else reject(new Error("The service worker failed to install"));
        }
        worker.addEventListener("statechange", checkState);
      });
    }
  } catch (error) {
    releaseSession(session);
    throw error;
  }
}

export function releaseSession(session) {
  if (sessions.delete(session) && !sessions.size) {
    navigator.serviceWorker.removeEventListener("message", onServiceWorkerMessage);
  }
}
