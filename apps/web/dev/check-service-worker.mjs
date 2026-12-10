// Checks the built service worker (dist/sw.js) after `vite build` by running it in a sandbox
// with stub browser globals and sending it fetch events (src/sw.ts, src/pwa-navigation.ts):
// - every page navigation reaches the network first, including URLs the precache holds;
// - a navigation that fails on the network gets the precached shell, with frames off;
// - other requests for precached files are still answered from the precache;
// - the precache manifest has exactly one index.html, the offline shell;
// - an update keeps its shell and assets when an older waiting worker activates while it
//   installs (two builds of the worker replayed over one shared CacheStorage);
// - a waiting worker answers PRECACHES for its own entry script (true, another URL false)
//   without activating, which lets a page on the same version activate it silently;
// - its install routes the BFF (sign-in pages included) to the network, other navigations
//   and precached files outside /assets/ to itself, /assets/ to Cache Storage and every other
//   request on its origin to the network, with patterns URLPattern takes (checked where Node
//   has it), including for a precached path with pattern syntax characters in it;
// - every precached assets/ file has no revision, so its cache key is its URL.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

const ORIGIN = "https://chat.example";
/** A precached path with URLPattern syntax characters in it, which the update replay adds. */
const SPECIAL = "/icons/a:b+(c)*{d}.png";
const SHELL_POLICY = "default-src 'self'; frame-src https://sandbox.example; frame-ancestors 'none'";
const sw = readFileSync(new URL("../dist/sw.js", import.meta.url), "utf8");
const problems = [];

const manifest = [...sw.matchAll(/"url":"([^"]+)"/g)].map((m) => m[1]);
const shells = manifest.filter((url) => url === "index.html").length;
if (shells !== 1) problems.push(`expected one index.html in the precache manifest, found ${shells}`);
// Hashed build files carry no revision, so each one's cache key is its own URL: what the
// worker's `/assets/*` route reads straight from Cache Storage.
const entries = [...sw.matchAll(/\{"revision":(null|"[^"]*"),"url":"([^"]+)"\}/g)].map((m) => ({ revision: m[1], url: m[2] }));
const revisioned = entries.filter(({ url, revision }) => url.startsWith("assets/") && revision !== "null").map(({ url }) => url);
if (entries.length !== manifest.length || revisioned.length > 0) {
  problems.push(
    `every precached assets/ file must have "revision":null (read ${entries.length} of ${manifest.length} entries; revisioned: ${revisioned.join(", ") || "none"})`,
  );
}

/** Every request the worker sent to the network. */
const network = [];
let skipped = 0;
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
/** Every write the worker made to a cache, which no page navigation may make. */
const writes = [];
const urlOf = (request) => (typeof request === "string" ? new URL(request, ORIGIN).href : request.url);
const cache = {
  match: async (request) => precached(urlOf(request)),
  keys: async () => [],
  put: async (request) => {
    writes.push(urlOf(request));
  },
  add: async (request) => {
    writes.push(urlOf(request));
  },
  addAll: async (requests) => {
    writes.push(...requests.map(urlOf));
  },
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
  setTimeout,
  clearTimeout,
  AbortController,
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
  skipWaiting: async () => {
    skipped++;
  },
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
// Workbox writes to its caches after it answers, so let those writes land first.
await new Promise((resolve) => setTimeout(resolve, 100));
// A page that reached the network must not be stored: a cached page keeps its old content policy.
if (writes.length > 0) problems.push(`navigations wrote to a cache: ${writes.join(", ")}`);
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

// A page on the waiting version asks it whether it precaches the page's entry script.
const precaches = (url) => {
  let answer;
  for (const listener of listeners.message ?? [])
    listener({ data: { type: "PRECACHES", url }, ports: [{ postMessage: (v) => (answer = v) }] });
  return answer;
};
const pageEntry = manifest.find((url) => /^assets\/index-[^/]+\.js$/.test(url));
if (!pageEntry || precaches(`/${pageEntry}`) !== true || precaches("/assets/index-other.js") !== false || skipped !== 0) {
  problems.push(`PRECACHES did not answer true for its own entry and false for another without activating (entry ${pageEntry})`);
}

/**
 * Whether a string `urlPattern` (a path with `*` wildcards, `\`-escaped characters and plain
 * `{…}` groups, as the worker writes them) matches `url` as the browser reads it: resolved
 * against the worker's URL, so only this origin. The URLPattern global is not in every Node
 * version this repository supports; where it is, its answer must agree, and a pattern it
 * refuses is a problem (the browser would refuse every rule with it).
 */
function routedByPathPattern(pattern, url) {
  const base = new URL(`${ORIGIN}/sw.js`);
  const target = new URL(url);
  const source = pattern.replace(/\\(.)|(\*)|([{}])|([.+?^$()|[\]\\/])/g, (_all, escaped, star, group, special) =>
    star ? ".*" : group ? (group === "{" ? "(?:" : ")") : `\\${escaped ?? special}`,
  );
  const routed = target.origin === base.origin && new RegExp(`^${source}$`).test(target.pathname);
  if (typeof URLPattern === "function") {
    let real;
    try {
      real = new URLPattern(pattern, base.href).test(url);
    } catch (error) {
      problems.push(`URLPattern refuses the route pattern ${JSON.stringify(pattern)}: ${error.message}`);
      return routed;
    }
    if (real !== routed) problems.push(`URLPattern says ${JSON.stringify(pattern)} ${real ? "matches" : "does not match"} ${url}`);
  }
  return routed;
}

/** The source of the first static rule that takes a request, as the browser picks it, or null when none does. */
function routeFor(rules, url, mode) {
  const rule = rules.find(({ condition }) =>
    condition?.requestMode !== undefined ? condition.requestMode === mode : routedByPathPattern(condition?.urlPattern ?? "", url),
  );
  return rule?.source ?? null;
}

// Two builds of this worker over one shared CacheStorage: v3 installs while v2 waits, the
// older v2 activates (Reload now), then v3 activates. Workbox's activate cleanup in v2 removes
// v3's entries and v3's removes v2's; v3 must end with its own shell and entry script, and
// answer an offline navigation with that shell.
async function replayUpdateRace() {
  const stores = new Map();
  let replayOnline = true;
  /** The build the server holds: a worker fetching after the next deploy gets that deploy's files. */
  let deployed = "v2";
  const keyOf = (r) => (typeof r === "string" ? new URL(r, ORIGIN).href : r.url);
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    return {
      match: async (r, options = {}) => {
        const key = keyOf(r);
        if (m.has(key)) return m.get(key).clone();
        if (options.ignoreSearch) for (const [k, v] of m) if (k.split("?")[0] === key.split("?")[0]) return v.clone();
        return undefined;
      },
      put: async (r, response) => void m.set(keyOf(r), response.clone()),
      keys: async () => [...m.keys()].map((url) => new Request(url)),
      delete: async (r) => m.delete(keyOf(r)),
    };
  };
  const storage = {
    open,
    match: async (r, options) => {
      for (const name of stores.keys()) {
        const hit = await (await open(name)).match(r, options);
        if (hit) return hit;
      }
    },
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    has: async (name) => stores.has(name),
  };
  const entry = manifest.find((url) => /^assets\/index-[^/]+\.js$/.test(url));
  const build = (tag) => {
    const listeners = {};
    class ExtendableEvent {
      constructor(type) {
        this.type = type;
        this.pending = [];
      }
      waitUntil(promise) {
        this.pending.push(promise);
      }
      addRoutes(rules) {
        routed.push(...rules);
        return Promise.resolve();
      }
    }
    const scope = {
      console,
      setTimeout,
      clearTimeout,
      AbortController,
      URL,
      Headers,
      Request,
      Response,
      ExtendableEvent,
      FetchEvent,
      location: new URL(`${ORIGIN}/sw.js`),
      registration: { scope: `${ORIGIN}/` },
      caches: storage,
      fetch: async (r) => {
        if (!replayOnline) throw new TypeError("Failed to fetch");
        const path = new URL(keyOf(r)).pathname;
        // Each deploy's shell loads that deploy's entry script, which the repair checks.
        if (path === "/index.html") {
          return new Response(
            `<!doctype html><title>${deployed}</title><script type="module" crossorigin src="/assets/index-${deployed}.js"></script>`,
            {
              headers: { "content-type": "text/html", "content-security-policy": SHELL_POLICY },
            },
          );
        }
        return new Response(`${deployed} ${path}`);
      },
      addEventListener: (type, listener) => {
        listeners[type] ??= [];
        listeners[type].push(listener);
      },
      skipWaiting: async () => {},
    };
    scope.self = scope;
    // Each build also precaches a file whose path has URLPattern syntax characters in it.
    const source = sw
      .replace(/("revision":")[^"]+(","url":"index\.html")/, `$1${tag}$2`)
      .replaceAll(`"url":"${entry}"`, `"url":"assets/index-${tag}.js"`)
      .replace(/\{"revision":("[^"]*"|null),"url":"index\.html"\}/, `$&,{"revision":"s1","url":"${SPECIAL.slice(1)}"}`);
    vm.runInNewContext(source, scope, { filename: `dist/sw.js (${tag})` });
    return {
      run: async (type) => {
        const event = new ExtendableEvent(type);
        for (const listener of listeners[type] ?? []) listener(event);
        await Promise.all(event.pending);
      },
      navigate: async (path) => {
        const request = {
          url: new URL(path, ORIGIN).href,
          mode: "navigate",
          method: "GET",
          headers: new Headers(),
          destination: "document",
        };
        request.clone = () => request;
        const event = new FetchEvent(request);
        for (const listener of listeners.fetch ?? []) listener(event);
        const response = await event.response?.catch(() => undefined);
        return response ? await response.text() : undefined;
      },
    };
  };
  const stored = async () => {
    const found = [];
    for (const name of stores.keys()) {
      for (const [key, response] of stores.get(name))
        found.push({ key, line: `${new URL(key).pathname} ${await response.clone().text()}` });
    }
    return found;
  };
  const routed = [];
  const v2 = build("v2");
  const v3 = build("v3");
  await v2.run("install");
  // String rules, which the browser resolves against the worker's URL (this origin only): only
  // navigations and the precached files outside /assets/ reach the worker, /assets/ comes from
  // Cache Storage, and everything else on this origin goes to the network.
  const expected = [
    // The BFF, its sign-in pages included, never reaches the worker.
    ...["/bff/auth/login", "/bff/auth/callback?code=c&state=s"].map((path) => [`${ORIGIN}${path}`, "navigate", "network"]),
    ...["/", "/inbox"].map((path) => [`${ORIGIN}${path}`, "navigate", "fetch-event"]),
    [`${ORIGIN}/assets/index-v2.js`, "cors", "cache"],
    [`${ORIGIN}/assets/not-precached.js`, "no-cors", "cache"],
    ...[...manifest.filter((url) => !url.startsWith("assets/")), SPECIAL.slice(1)].map((url) => [
      `${ORIGIN}/${url}`,
      "no-cors",
      "fetch-event",
    ]),
    // A different name where the `:` stands: a bare `:b` would be a URLPattern named group
    // and match it, so this catches a `:` left unescaped.
    ...[
      "/bff/session",
      "/bff/api/workspaces/w1/chat/stream",
      "/not-precached.txt",
      "/assetsx/a.js",
      "/icons/a:bb(c)*.png",
      "/icons/aZZ+(c)*{d}.png",
    ].map((path) => [`${ORIGIN}${path}`, "cors", "network"]),
    ["https://other.example/assets/index-v2.js", "cors", null],
  ];
  const wrong = expected.filter(([url, mode, source]) => routeFor(routed, url, mode) !== source).map(([url, mode]) => `${mode} ${url}`);
  // Where Node has URLPattern, every pattern must be one the browser takes: it refuses the
  // whole list over one bad pattern, which would leave every request to the fetch listener.
  if (typeof URLPattern === "function") {
    for (const { condition } of routed) {
      if (typeof condition?.urlPattern !== "string") continue;
      try {
        new URLPattern(condition.urlPattern, `${ORIGIN}/sw.js`);
      } catch (error) {
        problems.push(`URLPattern refuses the route pattern ${JSON.stringify(condition.urlPattern)}: ${error.message}`);
      }
    }
  }
  if (routed.at(-1)?.condition?.urlPattern !== "/*" || wrong.length > 0) {
    problems.push(`install routes requests wrongly (${wrong.join(", ") || "no catch-all last"}; got ${JSON.stringify(routed)})`);
  }
  deployed = "v3";
  await v3.run("install");
  await v2.run("activate");
  await v3.run("activate");
  const after = await stored();
  const v3Shell = after.some(({ key, line }) => key.includes("__WB_REVISION__=v3") && line.includes("<title>v3</title>"));
  const v3Entry = after.some(({ line }) => line === "/assets/index-v3.js v3 /assets/index-v3.js");
  if (!v3Shell || !v3Entry) {
    problems.push(
      `after an older waiting worker activated during an update, the precache lacks v3's ${v3Shell ? "" : "shell "}${v3Entry ? "" : "entry script"}`,
    );
  }
  // The shell must be where v3's own lookup finds it (its revisioned cache key), not just somewhere.
  replayOnline = false;
  for (const path of ["/", "/inbox"]) {
    const offline = await v3.navigate(path);
    if (!offline?.includes("<title>v3</title>")) {
      problems.push(`after the update, an offline navigation to ${path} did not get v3's shell (got ${JSON.stringify(offline)})`);
    }
  }
  // Files both versions share stay as either installed them; the older version's own entries go.
  if (after.some(({ key }) => key.includes("__WB_REVISION__=v2") || key.endsWith("/assets/index-v2.js"))) {
    problems.push("after the update, the precache still holds the older version's own shell or entry script");
  }
}
try {
  await replayUpdateRace();
} catch (error) {
  problems.push(`the update replay failed: ${error.message}`);
}

// The worker's Workbox modules (package.json) must match the workbox-build that vite-plugin-pwa
// uses to inject the manifest, so the pins move together with the plugin.
const web = createRequire(new URL("../package.json", import.meta.url));
const build = createRequire(web.resolve("vite-plugin-pwa/package.json"))("workbox-build/package.json").version;
for (const name of ["workbox-precaching", "workbox-routing", "workbox-strategies"]) {
  const version = web(`${name}/package.json`).version;
  if (version !== build) problems.push(`${name} ${version} differs from vite-plugin-pwa's workbox-build ${build}`);
}

if (problems.length > 0) {
  console.error(`dist/sw.js:\n- ${[...new Set(problems)].join("\n- ")}`);
  process.exit(1);
}
console.log(
  `dist/sw.js: ${PAGES.length} navigations, including precached URLs, reached the network; offline they got the shell with frames off; precached assets come from the precache; no navigation wrote to a cache; an update keeps its shell, and serves it offline, when an older worker activates during its install; a waiting worker answers PRECACHES for its own entry without activating; install routes the BFF to the network and only other navigations and precached files to itself${typeof URLPattern === "function" ? " (URLPattern agrees)" : ""}; assets/ entries have no revision; Workbox modules match workbox-build ${build}`,
);
