// Checks the built service worker (dist/sw.js) after `vite build` by running it in a sandbox
// with stub browser globals and sending it fetch events (src/sw.ts, src/pwa-navigation.ts):
// - every page navigation reaches the network first, including URLs the precache holds;
// - a navigation that fails on the network gets the precached shell, with frames off;
// - other requests for precached files are still answered from the precache;
// - the precache manifest has exactly one index.html, the offline shell.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ORIGIN = "https://chat.example";
const SHELL_POLICY = "default-src 'self'; frame-src https://sandbox.example; frame-ancestors 'none'";
const sw = readFileSync(new URL("../dist/sw.js", import.meta.url), "utf8");
const problems = [];

const manifest = [...sw.matchAll(/"url":"([^"]+)"/g)].map((m) => m[1]);
const shells = manifest.filter((url) => url === "index.html").length;
if (shells !== 1) problems.push(`expected one index.html in the precache manifest, found ${shells}`);

/** Every request the worker sent to the network. */
const network = [];
let online = true;
const precached = (url) => {
  const path = new URL(url).pathname;
  if (path === "/index.html") {
    return new Response("<!doctype html><title>shell</title>", {
      headers: { "content-type": "text/html", "content-security-policy": SHELL_POLICY },
    });
  }
  return manifest.includes(path.slice(1)) ? new Response(`precached ${path}`) : undefined;
};
const cache = {
  match: async (request) => precached(typeof request === "string" ? new URL(request, ORIGIN).href : request.url),
  keys: async () => [],
  put: async () => {},
  delete: async () => true,
};

class FetchEvent {
  constructor(request) {
    this.request = request;
    this.response = undefined;
  }
  respondWith(response) {
    this.response = Promise.resolve(response);
  }
  waitUntil() {}
}

const listeners = {};
const sandbox = {
  console,
  URL,
  Headers,
  Request,
  Response,
  FetchEvent,
  location: new URL(`${ORIGIN}/sw.js`),
  registration: { scope: `${ORIGIN}/` },
  caches: { open: async () => cache, match: cache.match, keys: async () => [], delete: async () => true },
  fetch: async (request) => {
    const url = typeof request === "string" ? request : request.url;
    network.push(url);
    if (!online) throw new TypeError("Failed to fetch");
    return new Response(`network ${new URL(url).pathname}`);
  },
  addEventListener: (type, listener) => {
    listeners[type] ??= [];
    listeners[type].push(listener);
  },
  skipWaiting: async () => {},
  clients: { claim: async () => {} },
};
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
try {
  vm.runInNewContext(sw, sandbox, { filename: "dist/sw.js" });
} catch (error) {
  problems.push(`the worker does not run as a classic script: ${error.message}`);
}

/** Sends one request through the worker's fetch listeners and returns its answer. */
async function send(path, mode) {
  const url = new URL(path, ORIGIN).href;
  const request = {
    url,
    mode,
    method: "GET",
    headers: new Headers(),
    destination: mode === "navigate" ? "document" : "",
    clone: () => request,
  };
  const event = new FetchEvent(request);
  for (const listener of listeners.fetch ?? []) listener(event);
  // A request the worker failed to answer reads as no answer.
  const response = await event.response?.catch(() => undefined);
  return response ? { body: await response.text(), policy: response.headers.get("content-security-policy") } : undefined;
}

const PAGES = ["/", "/index", "/index.html", "/index.html?utm_source=x", "/favicon.svg", "/inbox"];
for (const path of PAGES) {
  const before = network.length;
  const answer = await send(path, "navigate");
  if (network.length !== before + 1 || answer?.body !== `network ${new URL(path, ORIGIN).pathname}`) {
    problems.push(`a navigation to ${path} did not reach the network first (got ${JSON.stringify(answer?.body)})`);
  }
}
online = false;
for (const path of ["/", "/index.html", "/inbox"]) {
  const answer = await send(path, "navigate");
  const frames = answer?.policy
    ?.split(";")
    .map((d) => d.trim())
    .filter((d) => d.startsWith("frame-src"));
  if (!answer?.body.includes("<title>shell</title>") || JSON.stringify(frames) !== `["frame-src 'none'"]`) {
    problems.push(`offline, a navigation to ${path} did not get the shell with frames off (got ${JSON.stringify(answer)})`);
  }
}
const asset = manifest.find((url) => url.startsWith("assets/"));
const before = network.length;
const cachedAsset = asset ? await send(`/${asset}`, "cors") : undefined;
if (!asset || network.length !== before || cachedAsset?.body !== `precached /${asset}`) {
  problems.push("a precached asset was not answered from the precache");
}

if (problems.length > 0) {
  console.error(`dist/sw.js:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(
  `dist/sw.js: ${PAGES.length} navigations, including precached URLs, reached the network; offline they got the shell with frames off; precached assets come from the precache`,
);
