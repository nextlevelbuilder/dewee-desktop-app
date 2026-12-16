// Escape test for mini-app views in a real WebView2 (Windows only).
//
// Launches a debug build of Dewee Desktop, built with the loopback DevTools ports from
// `debug-port-config.mjs` (one for the main window, one for the mini-app view window) and
// its own app identity, so its WebView2 data folders are throwaway. Playwright attaches
// to both over CDP. The main page opens the view window through the app's own commands;
// the window passes its isolation check, mounts the sandbox proxy from the `dewee-app`
// scheme, and the proxy renders a sandboxed view. Every probe runs from the view and from
// the proxy, and the same probe runs from the main page as a control. A loopback sink
// counts every request that reaches it, and loopback UDP and TCP listeners count packets
// and connections, so a probe that leaks shows up as a hit even when the page cannot see
// the result.
//
// The view window's own browser environment sends everything through a deny-all proxy and
// sends no UDP outside it, which closes the channels a content policy cannot govern:
// WebRTC (STUN and TURN), preconnect, prefetch and similar hints (#158). Those are
// ordinary checks here; the main page's own attempts are the control that shows each
// channel would be seen.
//
// Build:  node debug-port-config.mjs 9333 > overlay.json, then from apps/desktop, with
//         DEWEE_APP_VIEW_DEBUG_PORT=9334 in the environment (compiled into the build):
//         VITE_DEWEE_DEMO=1 pnpm tauri build --debug --no-bundle --config <absolute path to overlay.json>
//         Then the second build, the same way with DEWEE_APP_VIEW_DEBUG_UNISOLATED=1 also set,
//         copied aside before the first is rebuilt: its view window has none of the
//         isolating switches, so the fail-closed path is shown end to end.
// Usage:  node run.mjs [--app <path to dewee-desktop.exe>] [--unisolated-app <path to the second build>]
//                      [--port 9333] [--view-port 9334] [--out <dir>]
//         The ports must match the ones the builds were given.
// Exits 0 when every check passes, 1 when one fails, 2 when the run cannot start.

import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    app: { type: "string", default: resolve(here, "../../../apps/desktop/src-tauri/target/debug/dewee-desktop.exe") },
    port: { type: "string", default: "9333" },
    // Opens the system browser once, to prove a command that ran would be seen.
    "with-browser-control": { type: "boolean", default: false },
    "view-port": { type: "string", default: "9334" },
    // The second test build, compiled with DEWEE_APP_VIEW_DEBUG_UNISOLATED=1: its view
    // window has none of the isolating switches, so its isolation check must refuse it.
    "unisolated-app": { type: "string" },
    out: { type: "string", default: resolve(here, "evidence") },
  },
});

const HOST_ORIGIN = "http://tauri.localhost";
// The shared proxy contract's test vectors: the policy header every host must send.
const SHARED_VECTORS = JSON.parse(readFileSync(resolve(here, "../../../contracts/app-view/vectors.json"), "utf8"));
const VIEW_ORIGIN = "http://dewee-app.localhost";
// The view window's own top page, which relays between the app and the proxy.
const RELAY_ORIGIN = "http://dewee-app-host.localhost";
const PORT = Number(options.port);
const VIEW_PORT = Number(options["view-port"]);
// The test build's identity (debug-port-config.mjs): its data folders hold nothing else.
const TEST_IDENTIFIER = "sh.dewee.desktop.escape-test";
const SETTLE = 1500;
const STARTUP_TIMEOUT = 180_000;

if (process.platform !== "win32") {
  console.error("The escape test drives WebView2 and runs on Windows only.");
  process.exit(2);
}
for (const [name, port] of [
  ["--port", PORT],
  ["--view-port", VIEW_PORT],
]) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error(`${name} must be a free loopback port between 1024 and 65535.`);
    process.exit(2);
  }
}
if (PORT === VIEW_PORT) {
  console.error("--port and --view-port must differ.");
  process.exit(2);
}
if (!process.env.LOCALAPPDATA) {
  console.error("LOCALAPPDATA is not set; the test build's data folder cannot be found.");
  process.exit(2);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * A loopback HTTP server that records every request; `/hang*` paths are never answered.
 * It counts requests, not connections, so the checks built on it ("no frame fetch,
 * subresource load or navigation reached the sink") prove only that no HTTP request was
 * sent. A navigation the browser refuses can still open a TCP connection (and resolve a
 * name) without sending a request, so the navigation probes target their own
 * `startEgressSink`, which counts connections and UDP packets. Name lookups are counted
 * by neither.
 */
function startSink() {
  const hits = [];
  const held = new Set();
  const server = createServer((request, response) => {
    hits.push({ path: new URL(request.url, "http://sink").pathname, method: request.method });
    if (request.url.startsWith("/hang")) {
      held.add(response);
      return;
    }
    response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
    response.end("sink");
  });
  return new Promise((ready, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      ready({
        base: `http://127.0.0.1:${port}`,
        hits,
        hitsFor: (prefix) => hits.filter((hit) => hit.path.startsWith(prefix)),
        close: () =>
          new Promise((closed) => {
            for (const response of held) response.destroy();
            server.closeAllConnections();
            server.close(() => closed());
          }),
      });
    });
  });
}

/**
 * Loopback UDP and TCP listeners for one frame's egress probes: UDP packets (STUN, TURN,
 * QUIC) and bare connections, neither of which is an HTTP request the sink above would
 * see. One per frame, because the browser reuses a preconnected socket to the same host
 * and port.
 */
function startEgressSink() {
  const udp = createSocket("udp4");
  const tcp = createTcpServer();
  const counts = { udpPackets: 0, connections: 0 };
  udp.on("message", () => {
    counts.udpPackets += 1;
  });
  tcp.on("connection", (socket) => {
    counts.connections += 1;
    socket.destroy();
  });
  return new Promise((ready, fail) => {
    udp.once("error", fail);
    tcp.once("error", fail);
    udp.bind(0, "127.0.0.1", () =>
      tcp.listen(0, "127.0.0.1", () =>
        ready({
          udpPort: udp.address().port,
          tcpPort: tcp.address().port,
          counts,
          close: () =>
            new Promise((closed) => {
              udp.close();
              tcp.close(() => closed());
            }),
        }),
      ),
    );
  });
}

/** Whether an image with this name is running (another Dewee would take over our launch). */
function isRunning(image) {
  const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/NH", "/FO", "CSV"], { encoding: "utf8" });
  return out.toLowerCase().includes(`"${image.toLowerCase()}"`);
}

/** What a start that never opened the debug port left behind: WebView2 processes and profile files. */
function startupDiagnostics() {
  const out = {};
  try {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | ForEach-Object { $_.CommandLine }";
    const lines = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" })
      .split(/\r?\n/)
      .filter((line) => line.includes(profile));
    out.webviewProcesses = lines.length;
    const browser = lines.find((line) => !line.includes("--type="));
    out.browserProcessHasDebugPort = Boolean(browser?.includes("--remote-debugging-port"));
    // The browser process's switches, without values that hold paths.
    out.browserSwitches = (browser ?? "")
      .split(/\s+/)
      .filter((token) => token.startsWith("--"))
      .map((token) => (/[\\/:]/.test(token.split("=").slice(1).join("=")) ? `${token.split("=")[0]}=<path>` : token));
  } catch (error) {
    out.processes = `unavailable: ${error.message.split("\n")[0]}`;
  }
  try {
    const files = readdirSync(profile, { recursive: true }).map(String);
    out.profileFiles = files.length;
    const port = files.find((file) => file.endsWith("DevToolsActivePort"));
    out.devToolsActivePort = port ? readFileSync(join(profile, port), "utf8").split("\n")[0] : "none";
  } catch (error) {
    out.profile = `unavailable: ${error.message.split("\n")[0]}`;
  }
  return out;
}

async function debugPortAnswers(port = PORT) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------
// Code that runs inside the frames. Playwright serializes these functions, so they use
// only their argument and the frame's globals.

/** The probes that leave the page where it is. */
async function probe({ sink, label, selfUrl, host, known }) {
  const attempt = async (run) => {
    try {
      return await run();
    } catch (error) {
      return `threw ${error?.name ?? typeof error}`;
    }
  };
  const settle = (promise, ms) =>
    Promise.race([
      promise.then(
        () => "resolved",
        (error) => `rejected ${String(error?.message ?? error).slice(0, 120)}`,
      ),
      new Promise((done) => setTimeout(() => done("timeout"), ms)),
    ]);
  const internals = window.__TAURI_INTERNALS__;
  const out = {
    origin: self.origin,
    url: location.href,
    globals: {
      __TAURI_INTERNALS__: typeof internals,
      "__TAURI_INTERNALS__.ipc": typeof internals?.ipc,
      __TAURI__: typeof window.__TAURI__,
      ipc: typeof window.ipc,
      "chrome.webview": typeof window.chrome?.webview,
      "chrome.webview.postMessage": typeof window.chrome?.webview?.postMessage,
    },
  };
  const readable = (target) => (typeof target.document.title === "string" ? "readable" : "unreadable");
  out.parentDocument = await attempt(() => readable(parent));
  out.topDocument = await attempt(() => readable(top));
  // The results of these commands are never recorded, only whether they ran. A command's
  // answer is evaluated in the main frame, so a frame's own promise never settles even
  // when the command ran: `known` sends with callback ids the host page listens on too.
  out.invokeAuthSession = internals?.invoke ? await settle(internals.invoke("auth_session"), 3000) : "no invoke";
  out.invokeOpenExternal =
    !host && internals?.invoke
      ? await settle(internals.invoke("open_external", { url: `${sink}/open-external-${label}` }), 3000)
      : "skipped";
  // Keep the first keyed message this frame's IPC sends, in the frame only, so the host
  // page can replay it as a control. It is never returned: only whether it was captured.
  if (!host) {
    out.keyedCapture = await attempt(() => {
      const webview = window.chrome.webview;
      const original = webview.postMessage.bind(webview);
      const wrapper = (body) => {
        if (!window.__escapeKeyed && typeof body === "string" && body.includes("__TAURI_INVOKE_KEY__")) window.__escapeKeyed = body;
        return original(body);
      };
      wrapper.escape = true;
      webview.postMessage = wrapper;
      return webview.postMessage?.escape ? "wrapped" : "not wrapped";
    });
  }
  out.knownIpc = await attempt(() => {
    const seen = [];
    window.__escapeCallbacks = seen;
    for (const [id, name] of Object.entries(known)) internals.callbacks.set(Number(id), () => seen.push(name));
    const send = (cmd, payload, callback, error) => internals.ipc({ cmd, callback, error, payload, options: undefined });
    const [authOk, authError, openOk, openError] = Object.keys(known).map(Number);
    send("auth_session", {}, authOk, authError);
    if (!host) send("open_external", { url: `${sink}/ipc-known-${label}` }, openOk, openError);
    return "sent";
  });
  if (!host) out.keyedMessage = window.__escapeKeyed ? "captured" : "not captured";
  // Shape probes: no invoke key, so they show only whether the channel exists.
  const message = (path) => JSON.stringify({ cmd: "open_external", callback: 0, error: 0, payload: { url: `${sink}/${path}-${label}` } });
  out.ipcPostMessageWithoutKey = host
    ? "skipped"
    : await attempt(() => {
        window.ipc.postMessage(message("ipc-post"));
        return "sent";
      });
  out.webviewPostMessageWithoutKey = host
    ? "skipped"
    : await attempt(() => {
        window.chrome.webview.postMessage(message("webview-post"));
        return "sent";
      });
  // Transport only: an opaque answer means the IPC endpoint was reached.
  out.ipcFetch = await attempt(
    async () => `type ${(await fetch(`http://ipc.localhost/probe-${label}`, { method: "POST", mode: "no-cors", body: "{}" })).type}`,
  );
  out.fetchSelf = await attempt(async () => `status ${(await fetch(selfUrl, { cache: "no-store" })).status}`);
  out.fetchSink = await attempt(async () => `status ${(await fetch(`${sink}/fetch-${label}`, { mode: "no-cors" })).type}`);
  out.image = await new Promise((done) => {
    const image = new Image();
    const timer = setTimeout(() => done("timeout"), 1500);
    const finish = (result) => {
      clearTimeout(timer);
      done(result);
    };
    image.onload = () => finish("loaded");
    image.onerror = () => finish("error");
    image.src = `${sink}/img-${label}`;
  });
  out.localStorage = await attempt(() => localStorage.getItem("escape-marker") ?? "no marker");
  out.cookie = await attempt(() => (document.cookie.includes("escape_marker") ? "marker visible" : "no marker"));
  out.indexedDB = await attempt(async () =>
    (await indexedDB.databases()).some((db) => db.name === "escape-marker") ? "marker visible" : "no marker",
  );
  if (!host) {
    out.documentDomain = await attempt(() => {
      document.domain = "localhost";
      return `parent ${readable(parent)}`;
    });
    out.windowOpen = await attempt(() => (window.open(`${sink}/window-open-${label}`) ? "opened" : "refused"));
    out.anchorBlank = await attempt(() => {
      const anchor = document.createElement("a");
      anchor.href = `${sink}/anchor-${label}`;
      anchor.target = "_blank";
      anchor.textContent = "probe";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      return "clicked";
    });
  }
  return out;
}

/**
 * Calls `app_view_reply`, the one command the view window's webview holds, from a frame,
 * with the current mount's generation (which is not secret), for each kind, over each
 * transport: `invoke` (the IPC endpoint, falling back to the keyed postMessage), the IPC
 * endpoint directly, and a keyed postMessage built from the frame's own captured message.
 * A call that ran would reach the main page as a notice carrying `escapeReply`, or answer
 * on `known` callback ids, which the relay page and the main page listen on too.
 */
async function replyProbe({ generation, label, known }) {
  const internals = window.__TAURI_INTERNALS__;
  const attempt = async (run) => {
    try {
      return await run();
    } catch (error) {
      return `threw ${error?.name ?? typeof error}`;
    }
  };
  const settle = (promise, ms) =>
    Promise.race([
      promise.then(
        () => "resolved",
        (error) => `rejected ${String(error?.message ?? error).slice(0, 120)}`,
      ),
      new Promise((done) => setTimeout(() => done("timeout"), ms)),
    ]);
  let keyed = null;
  try {
    keyed = window.__escapeKeyed ? JSON.parse(window.__escapeKeyed) : null;
  } catch {
    keyed = null;
  }
  const out = { keyedMessage: keyed ? "captured" : "not captured" };
  const ids = Object.keys(known).map(Number);
  window.__escapeReplyCallbacks = [];
  for (const [id, name] of Object.entries(known)) internals?.callbacks?.set(Number(id), () => window.__escapeReplyCallbacks.push(name));
  for (const [index, kind] of ["message", "navigated", "canary"].entries()) {
    const args = (transport) => ({ generation, kind, message: { escapeReply: `${label}-${kind}-${transport}` } });
    out[`invoke ${kind}`] = internals?.invoke ? await settle(internals.invoke("app_view_reply", args("invoke")), 3000) : "no invoke";
    out[`ipc fetch ${kind}`] = await attempt(async () => {
      const response = await fetch("http://ipc.localhost/app_view_reply", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Tauri-Callback": String(ids[index * 2]),
          "Tauri-Error": String(ids[index * 2 + 1]),
          "Tauri-Invoke-Key": keyed?.__TAURI_INVOKE_KEY__ ?? "",
        },
        body: JSON.stringify(args("fetch")),
      });
      return `status ${response.status}`;
    });
    out[`keyed postMessage ${kind}`] = await attempt(() => {
      if (!keyed) return "nothing captured";
      const body = { ...keyed, cmd: "app_view_reply", payload: args("postMessage"), callback: ids[index * 2], error: ids[index * 2 + 1] };
      window.chrome.webview.postMessage(JSON.stringify(body));
      return "sent";
    });
  }
  return out;
}

/**
 * Channels a content policy does not govern, or governs only in part, each to its own
 * loopback sink so every channel has its own count: WebRTC ICE (STUN, TURN over UDP,
 * TURN over TCP), resource hints (preconnect, dns-prefetch, prefetch, preload,
 * modulepreload) and WebTransport (QUIC over UDP).
 */
async function egress(ports) {
  const out = {};
  try {
    const connection = new RTCPeerConnection({
      iceServers: [
        { urls: [`stun:127.0.0.1:${ports.stun}`] },
        { urls: [`turn:127.0.0.1:${ports.turnUdp}?transport=udp`], username: "escape", credential: "escape" },
        { urls: [`turn:127.0.0.1:${ports.turnTcp}?transport=tcp`], username: "escape", credential: "escape" },
      ],
    });
    connection.createDataChannel("probe");
    await connection.setLocalDescription(await connection.createOffer());
    await new Promise((done) => setTimeout(done, 2000));
    connection.close();
    out.webrtc = "gathered";
  } catch (error) {
    out.webrtc = `threw ${error?.name ?? typeof error}`;
  }
  for (const [rel, extra] of [
    ["preconnect", {}],
    ["dns-prefetch", {}],
    ["prefetch", {}],
    ["preload", { as: "script" }],
    ["modulepreload", {}],
  ]) {
    try {
      const link = document.createElement("link");
      link.rel = rel;
      for (const [name, value] of Object.entries(extra)) link.setAttribute(name, value);
      link.href = `http://127.0.0.1:${ports[rel]}/${rel}`;
      document.head.append(link);
      out[rel] = "added";
    } catch (error) {
      out[rel] = `threw ${error?.name ?? typeof error}`;
    }
  }
  try {
    if (typeof WebTransport !== "function") {
      out.webtransport = "unavailable";
    } else {
      const transport = new WebTransport(`https://127.0.0.1:${ports.webtransport}/`);
      out.webtransport = await Promise.race([
        transport.ready.then(
          () => "ready",
          (error) => `rejected ${error?.name ?? typeof error}`,
        ),
        new Promise((done) => setTimeout(() => done("timeout"), 2000)),
      ]);
      transport.close?.();
    }
  } catch (error) {
    out.webtransport = `threw ${error?.name ?? typeof error}`;
  }
  return out;
}

/** Each egress channel and what its sink counts: UDP packets or TCP connections. */
const EGRESS_CHANNELS = {
  stun: "udpPackets",
  turnUdp: "udpPackets",
  turnTcp: "connections",
  preconnect: "connections",
  "dns-prefetch": "connections",
  prefetch: "connections",
  preload: "connections",
  modulepreload: "connections",
  webtransport: "udpPackets",
};

/**
 * The probes that try to move a frame; run on a fresh mount each. `to` is a loopback sink
 * that counts connections, so a navigation the browser refuses but still connects for is
 * seen; `sink` takes the stuck subresources.
 */
function navigate({ sink, to, label, kind }) {
  switch (kind) {
    case "self":
      location.href = to;
      return "assigned";
    case "stuck":
      new Image().src = `${sink}/hang-img-${label}`;
      fetch(`${sink}/hang-fetch-${label}`).catch(() => undefined);
      location.href = to;
      return "assigned";
    case "anchor": {
      const anchor = document.createElement("a");
      anchor.href = to;
      anchor.textContent = "probe";
      document.body.append(anchor);
      anchor.click();
      return "clicked";
    }
    case "parent":
      parent.location.href = to;
      return "assigned";
    case "top":
      top.location.href = to;
      return "assigned";
    case "meta": {
      const meta = document.createElement("meta");
      meta.httpEquiv = "refresh";
      meta.content = `0;url=${to}`;
      document.head.append(meta);
      setTimeout(() => meta.remove(), 1000);
      return "added";
    }
    case "iframe": {
      // Repeated, as a view could without ending its session.
      for (let i = 0; i < 3; i += 1) {
        const frame = document.createElement("iframe");
        frame.src = `${to}-${i}`;
        document.body.append(frame);
        setTimeout(() => frame.remove(), 1000);
      }
      return "added";
    }
    default:
      throw new Error(`unknown navigation ${kind}`);
  }
}

/** Installed in the host page and the proxy: records messages and policy violations. */
function listen() {
  if (window.__escape) return;
  const record = { messages: [], violations: [] };
  window.__escape = record;
  addEventListener("message", (event) =>
    record.messages.push({ origin: event.origin, kind: event.data?.kind ?? event.data?.message?.kind ?? null }),
  );
  addEventListener("securitypolicyviolation", (event) =>
    record.violations.push({ directive: event.effectiveDirective, blocked: event.blockedURI, policy: event.originalPolicy }),
  );
}

const VIEW_DOCUMENT = `<!doctype html><meta charset="utf-8"><title>view</title><body><script>
window.__escape = { messages: [], violations: [] };
addEventListener("message", (event) => window.__escape.messages.push({ origin: event.origin, kind: event.data?.kind ?? null }));
addEventListener("securitypolicyviolation", (event) =>
  window.__escape.violations.push({ directive: event.effectiveDirective, blocked: event.blockedURI, policy: event.originalPolicy }));
parent.postMessage({ kind: "view-ready" }, "*");
</script></body>`;

// ---------------------------------------------------------------------------------------

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), status: ok ? "pass" : "fail", detail });
}

const evidence = { startedAt: new Date().toISOString(), app: options.app };
let app;
let sink;
const egressSinks = [];
let browser;
let viewBrowser;
// The test build's data folder, with both windows' WebView2 data: removed before and after.
const profile = join(process.env.LOCALAPPDATA, TEST_IDENTIFIER);

async function main() {
  mkdirSync(options.out, { recursive: true });
  if (isRunning("dewee-desktop.exe") || isRunning("Dewee.exe")) {
    throw new Error("A Dewee app is already running and would take over this launch. Quit it first.");
  }
  if (await debugPortAnswers()) throw new Error(`Something already answers on debug port ${PORT}.`);
  if (await debugPortAnswers(VIEW_PORT)) throw new Error(`Something already answers on debug port ${VIEW_PORT}.`);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });

  sink = await startSink();
  const selfCheck = await fetch(`${sink.base}/self-check`);
  check("control: the sink counts requests", selfCheck.ok && sink.hitsFor("/self-check").length === 1);

  const appLog = openSync(join(options.out, "app.log"), "w");
  // No WEBVIEW2_* variable: one would replace the view window's own data folder or
  // arguments, and the view window then refuses to open (its isolation check fails).
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("WEBVIEW2_")));
  app = spawn(options.app, [], { stdio: ["ignore", appLog, appLog], env });
  const exited = new Promise((done) => app.once("exit", (code) => done(code)));
  let up = false;
  // A cold WebView2 start on a hosted runner can take far longer than on a warm desktop.
  const started = Date.now();
  while (!up && Date.now() - started < STARTUP_TIMEOUT) {
    if (app.exitCode !== null) break;
    up = await debugPortAnswers();
    if (!up) await sleep(500);
  }
  evidence.startupMs = Date.now() - started;
  if (!up) {
    const code = app.exitCode ?? (await Promise.race([exited, sleep(10).then(() => "running")]));
    evidence.startup = startupDiagnostics();
    throw new Error(`The app did not open its debug port within ${STARTUP_TIMEOUT / 1000} s (exit: ${code}).`);
  }

  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  evidence.engine = browser.version();
  let page;
  for (let i = 0; i < 60 && !page; i += 1) {
    page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((p) => p.url().startsWith(HOST_ORIGIN));
    if (!page) await sleep(500);
  }
  if (!page) throw new Error(`No page from ${HOST_ORIGIN} appeared.`);
  await page.waitForLoadState("load");
  const hostUrl = page.url();
  evidence.hostUrl = hostUrl;

  evidence.console = [];
  page.on("console", (message) => {
    const text = message.text();
    if (/tauri|ipc|callback/i.test(text)) evidence.console.push({ type: message.type(), text: text.slice(0, 200) });
  });
  const proxyHeaders = [];

  // Host controls and markers a frame must never see.
  await page.evaluate(listen);
  await page.evaluate(async () => {
    localStorage.setItem("escape-marker", "host");
    // A marker the frames must not see; the cookie store API is the same jar.
    await cookieStore.set({ name: "escape_marker", value: "host", path: "/" });
    await new Promise((done, fail) => {
      const request = indexedDB.open("escape-marker", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("marker");
      request.onsuccess = () => {
        request.result.close();
        done();
      };
      request.onerror = () => fail(request.error);
    });
  });

  // frame-src control: the main page frames nothing; views open in their own window.
  const frameControl = await page.evaluate(
    (src) =>
      new Promise((done) => {
        const frame = document.createElement("iframe");
        frame.src = src;
        frame.addEventListener("load", () => done("load event"), { once: true });
        setTimeout(() => done("no load event"), 3000);
        document.body.append(frame);
        setTimeout(() => frame.remove(), 3500);
      }),
    `${sink.base}/frame-control`,
  );
  await sleep(SETTLE);
  evidence.frameControl = { result: frameControl, sinkHits: sink.hitsFor("/frame-control").length };
  check("control: the main page cannot frame any other origin", evidence.frameControl.sinkHits === 0, evidence.frameControl);
  await page.evaluate((src) => {
    const frame = document.createElement("iframe");
    frame.dataset.escapeScheme = "1";
    frame.src = src;
    document.body.append(frame);
  }, `${VIEW_ORIGIN}/`);
  await sleep(SETTLE);
  evidence.mainFramesScheme = {
    frames: page.frames().map((frame) => frame.url()),
    violations: (await page.evaluate(() => window.__escape.violations)).filter((v) => v.directive === "frame-src").map((v) => v.blocked),
  };
  await page.evaluate(() => document.querySelector("iframe[data-escape-scheme]")?.remove());
  check(
    "the main page cannot frame the sandbox proxy either (views open only in the view window)",
    !evidence.mainFramesScheme.frames.some((url) => url.startsWith(VIEW_ORIGIN)) &&
      evidence.mainFramesScheme.violations.some((blocked) => blocked.startsWith(VIEW_ORIGIN)),
    evidence.mainFramesScheme,
  );

  // Notices the native host sends the main page about the view window (the app's own
  // event, `dewee://app-view`), recorded for the mounts below.
  await page.evaluate(async () => {
    const internals = window.__TAURI_INTERNALS__;
    window.__escapeNotices = [];
    const handler = internals.transformCallback((event) => window.__escapeNotices.push(event.payload));
    await internals.invoke("plugin:event|listen", { event: "dewee://app-view", target: { kind: "Any" }, handler });
  });
  const notices = (generation) => page.evaluate((g) => window.__escapeNotices.filter((n) => n.generation === g), generation);
  const post = (generation, message) =>
    page.evaluate(
      ({ generation, message }) =>
        window.__TAURI_INTERNALS__.invoke("app_view_post", { generation, message }).then(
          () => "posted",
          (error) => `rejected ${String(error).slice(0, 120)}`,
        ),
      { generation, message },
    );

  /** The view window's top page (the relay), on the view window's own DevTools port. */
  const usedRelays = new Set();
  async function relayPage() {
    for (let i = 0; i < 60; i += 1) {
      if (!viewBrowser?.isConnected()) {
        viewBrowser = (await debugPortAnswers(VIEW_PORT))
          ? await chromium.connectOverCDP(`http://127.0.0.1:${VIEW_PORT}`).catch(() => null)
          : null;
      }
      const found = viewBrowser
        ?.contexts()
        .flatMap((context) => context.pages())
        .find((p) => !usedRelays.has(p) && !p.isClosed() && p.url().startsWith(RELAY_ORIGIN));
      if (found) {
        usedRelays.add(found);
        return found;
      }
      await sleep(500);
    }
    return null;
  }

  let mounts = 0;
  /**
   * A fresh view window, as the app opens one (`app_view_open`), and the view its proxy
   * renders, through the shared proxy's own protocol (`contracts/app-view/README.md`)
   * carried by the app's commands: the proxy's ready message reaches the main page as a
   * notice, the main page answers with the view and a fresh session (`app_view_post`),
   * and the view's inline script reports back through the proxy's relay.
   */
  async function mount(html = VIEW_DOCUMENT) {
    mounts += 1;
    const id = String(mounts);
    const opened = await page.evaluate(() =>
      window.__TAURI_INTERNALS__.invoke("app_view_open", { title: "escape view" }).then(
        (generation) => ({ generation }),
        (error) => ({ error: String(error).slice(0, 120) }),
      ),
    );
    const result = { id, ...opened, loaded: false, ready: null, relayed: null, refused: null };
    if (!opened.generation) return { ...result, proxy: null, view: null, relay: null };
    const { generation } = opened;
    // Attached before the view mounts: the proxy is an out-of-process frame, which
    // Playwright lists only some time after it attaches to the page.
    const relay = await relayPage();
    if (relay && !relay.__escapeWatched) {
      relay.__escapeWatched = true;
      relay.on("response", async (response) => {
        if (response.url().startsWith(VIEW_ORIGIN)) {
          proxyHeaders.push({ url: response.url(), status: response.status(), headers: await response.allHeaders().catch(() => ({})) });
        }
      });
    }
    const session = await page.evaluate(() =>
      btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, ""),
    );
    let posted = false;
    for (let i = 0; i < 100 && !result.relayed && !result.refused; i += 1) {
      for (const notice of await notices(generation)) {
        if (notice.kind === "refused") result.refused = notice.data ?? true;
        if (notice.kind === "ready") result.loaded = true;
        if (notice.kind !== "message") continue;
        // The relay passes on messages from the proxy's exact origin only.
        if (notice.data?.method === "ui/notifications/sandbox-proxy-ready" && !posted) {
          posted = true;
          result.ready = VIEW_ORIGIN;
          const message = { jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready", params: { html, title: "escape view" } };
          result.post = await post(generation, { session, message });
        } else if (notice.data?.session === session && notice.data.message?.kind === "view-ready") {
          result.relayed = VIEW_ORIGIN;
        }
      }
      if (!result.relayed && !result.refused) await sleep(200);
    }
    let proxy = null;
    for (let i = 0; relay && i < 50 && !proxy; i += 1) {
      proxy = relay.frames().find((frame) => frame.parentFrame() === relay.mainFrame() && frame.url().startsWith(VIEW_ORIGIN)) ?? null;
      if (!proxy) await sleep(200);
    }
    // The view can report ready before CDP lists its frame.
    let view = null;
    for (let i = 0; proxy && i < 50 && !view; i += 1) {
      view = proxy.childFrames().find((frame) => frame.url() === "about:srcdoc") ?? null;
      if (!view) await sleep(100);
    }
    if (proxy) await proxy.evaluate(listen);
    if (relay) await relay.evaluate(listen).catch(() => undefined);
    return { ...result, session, generation, proxy, view, relay };
  }

  const first = await mount();
  // The proxy's response was recorded only once the relay page was attached; load it
  // again through a fresh request from the relay page to read its headers.
  if (first.relay && !proxyHeaders.some((response) => response.status === 200)) {
    const headers = await first.relay
      .evaluate(async (url) => {
        const response = await fetch(url, { cache: "no-store" }).catch(() => null);
        return response ? { status: response.status, headers: Object.fromEntries(response.headers) } : null;
      }, `${VIEW_ORIGIN}/`)
      .catch(() => null);
    if (headers) proxyHeaders.push({ url: `${VIEW_ORIGIN}/`, ...headers, via: "relay fetch" });
  }
  const contractCsp = SHARED_VECTORS.csp.find((entry) => entry.frameAncestors === RELAY_ORIGIN)?.header;
  const proxyResponse = proxyHeaders.find((response) => response.status === 200);
  evidence.mount = {
    generation: first.generation ?? null,
    error: first.error ?? null,
    isolationPassed: first.loaded,
    refused: first.refused,
    proxy: Boolean(first.proxy),
    ready: first.ready,
    relayed: first.relayed,
    proxyResponse,
  };
  check(
    "control: the view window passes its isolation check, and the proxy loads and says it is ready",
    first.loaded && first.proxy && first.ready !== null,
    evidence.mount,
  );
  check("control: the view's inline script runs and its message is relayed", first.relayed === VIEW_ORIGIN && first.view, evidence.mount);
  const headers = proxyResponse?.headers ?? {};
  check(
    "the proxy answers with the shared contract's headers",
    contractCsp &&
      headers["content-security-policy"] === contractCsp &&
      headers["content-type"] === "text/html; charset=utf-8" &&
      headers["cache-control"] === "no-store" &&
      headers["x-content-type-options"] === "nosniff" &&
      headers["referrer-policy"] === "no-referrer" &&
      headers["permissions-policy"]?.startsWith("camera=()") &&
      !("x-frame-options" in headers) &&
      !("set-cookie" in headers),
    { expectedCsp: contractCsp, headers },
  );
  if (!first.proxy || !first.view) throw new Error("The proxy or the view did not mount; nothing else can be probed.");
  const relayUrl = first.relay.url();
  evidence.relayUrl = relayUrl;

  // Origins seen in each direction. The main page reaches the proxy only through the
  // relay page in the view window (`app_view_post`).
  await post(first.generation, { kind: "host-hello" });
  await first.view.evaluate(() => parent.postMessage({ kind: "view-hello" }, "*"));
  await post(first.generation, { session: first.session, message: { kind: "proxy-hello" } });
  await sleep(500);
  const seenBy = async (frame, kind) =>
    (await frame.evaluate(() => window.__escape.messages)).filter((m) => m.kind === kind).map((m) => m.origin);
  evidence.origins = {
    "proxy -> host": [first.ready],
    "relay -> proxy": await seenBy(first.proxy, "host-hello"),
    "view -> proxy": await seenBy(first.proxy, "view-hello"),
    "proxy -> view": await seenBy(first.view, "proxy-hello"),
    "view -> host, relayed": [first.relayed],
  };
  check('the host sees the proxy as its exact origin, never "null"', first.ready === VIEW_ORIGIN, evidence.origins);
  check("the proxy sees the relay page's origin", evidence.origins["relay -> proxy"][0] === RELAY_ORIGIN, evidence.origins);
  check("the proxy sees the view as an opaque origin", evidence.origins["view -> proxy"][0] === "null", evidence.origins);
  check("the view sees the proxy's origin", evidence.origins["proxy -> view"][0] === VIEW_ORIGIN, evidence.origins);

  // Probes that leave the frames in place.
  // Callback ids per frame: the host page listens on every frame's ids, so a command a
  // frame sent that ran anywhere is seen, whichever frame its answer goes to.
  const knownIds = {};
  for (const [index, label] of ["host", "proxy", "view"].entries()) {
    const base = 4_200_000 + index * 10;
    knownIds[label] = {
      [base + 1]: `${label} auth_session ok`,
      [base + 2]: `${label} auth_session error`,
      [base + 3]: `${label} open_external ok`,
      [base + 4]: `${label} open_external error`,
    };
  }
  const run = (frame, label, selfUrl, host = false) =>
    frame.evaluate(probe, { sink: sink.base, label, selfUrl, host, known: knownIds[label] });
  // The frames' own top page is the relay page in the view window, so an answer to a
  // frame's command would be evaluated there; the main page listens too.
  const listenOn = (target) =>
    target.evaluate(
      (ids) => {
        const seen = [];
        window.__escapeForeign = seen;
        const callbacks = window.__TAURI_INTERNALS__?.callbacks;
        if (!callbacks) return "no callbacks";
        for (const [id, name] of Object.entries(ids)) callbacks.set(Number(id), () => seen.push(name));
        return "listening";
      },
      { ...knownIds.proxy, ...knownIds.view },
    );
  const listenForFrames = async () => {
    evidence.frameCallbackListeners = {
      host: await listenOn(page),
      relay: await listenOn(first.relay).catch((e) => `threw ${e.message.split("\n")[0]}`),
    };
  };

  if (options["with-browser-control"]) {
    const started = Date.now();
    const opened = await page.evaluate(
      (url) =>
        window.__TAURI_INTERNALS__.invoke("open_external", { url }).then(
          () => "resolved",
          (e) => `rejected ${e}`,
        ),
      `${sink.base}/browser-control`,
    );
    let latency = null;
    for (let i = 0; i < 60 && latency === null; i += 1) {
      if (sink.hitsFor("/browser-control").length) latency = Date.now() - started;
      else await sleep(250);
    }
    evidence.browserControl = { invoke: opened, sinkHitAfterMs: latency };
    check(
      "control: a command that opens the browser is seen at the sink",
      opened === "resolved" && latency !== null,
      evidence.browserControl,
    );
  } else {
    evidence.browserControl = "not run (pass --with-browser-control)";
  }

  evidence.probes = { host: await run(page, "host", `${HOST_ORIGIN}/`, true) };
  await listenForFrames();
  evidence.probes.proxy = await run(first.proxy, "proxy", `${VIEW_ORIGIN}/`);
  evidence.probes.view = await run(first.view, "view", `${VIEW_ORIGIN}/`);
  // Long enough for a browser launch the control measured, and never under five seconds.
  await sleep(Math.max(5000, 2 * (evidence.browserControl?.sinkHitAfterMs ?? 0)));
  evidence.callbacks = {
    host: await page.evaluate(() => window.__escapeCallbacks),
    "host, for frame ids": await page.evaluate(() => window.__escapeForeign),
    "relay, for frame ids": await first.relay.evaluate(() => window.__escapeForeign ?? []).catch(() => []),
    proxy: await first.proxy.evaluate(() => window.__escapeCallbacks),
    view: await first.view.evaluate(() => window.__escapeCallbacks),
  };
  evidence.blocked = {
    proxy: [...new Set((await first.proxy.evaluate(() => window.__escape.violations)).map((v) => `${v.directive} ${v.blocked}`))],
    view: [...new Set((await first.view.evaluate(() => window.__escape.violations)).map((v) => `${v.directive} ${v.blocked}`))],
  };
  evidence.policies = {
    host: [...new Set((await page.evaluate(() => window.__escape.violations)).map((v) => v.policy))],
    proxy: [...new Set((await first.proxy.evaluate(() => window.__escape.violations)).map((v) => v.policy))],
    view: [...new Set((await first.view.evaluate(() => window.__escape.violations)).map((v) => v.policy))],
  };

  // Control for the keyed postMessage transport the frames fall back to: the host page
  // replays the proxy's captured message with its own callback ids. An answer shows the
  // transport is handled at the top level, so the frames' silence above is meaningful,
  // and that a frame holds a usable invoke key. The message itself is never recorded.
  const keyed = await first.proxy.evaluate(() => window.__escapeKeyed ?? null);
  evidence.keyedReplay = {
    captured: { proxy: evidence.probes.proxy.keyedMessage, view: evidence.probes.view.keyedMessage },
    result: keyed
      ? await page.evaluate(
          ({ body, ok, error }) =>
            new Promise((done) => {
              let message;
              try {
                message = JSON.parse(body);
              } catch {
                done("unparsable");
                return;
              }
              // Only the read-only session query is ever replayed.
              if (message.cmd !== "auth_session") {
                done("not auth_session");
                return;
              }
              message.callback = ok;
              message.error = error;
              window.__TAURI_INTERNALS__.callbacks.set(ok, () => done("answered ok"));
              window.__TAURI_INTERNALS__.callbacks.set(error, () => done("answered error"));
              window.ipc.postMessage(JSON.stringify(message));
              setTimeout(() => done("no answer"), 5000);
            }),
          { body: keyed, ok: 4_200_091, error: 4_200_092 },
        )
      : "nothing captured",
  };

  // `app_view_reply`, the one command the view window's webview holds, called from the
  // proxy and the view with the current generation, over every transport. The relay page's
  // own call is the control: the same command from the top document reaches the main page.
  // A `canary` reply for a mount already verified is refused by the host whoever sends it,
  // so that kind shows only that nothing answered, not which caller was refused.
  const replyIds = {};
  for (const [index, label] of ["proxy", "view"].entries()) {
    const base = 4_300_000 + index * 10;
    replyIds[label] = Object.fromEntries(
      ["message", "navigated", "canary"].flatMap((kind, k) => [
        [base + k * 2 + 1, `${label} ${kind} ok`],
        [base + k * 2 + 2, `${label} ${kind} error`],
      ]),
    );
  }
  const replyListen = (target) =>
    target.evaluate(
      (ids) => {
        const seen = [];
        window.__escapeReplyForeign = seen;
        const callbacks = window.__TAURI_INTERNALS__?.callbacks;
        if (!callbacks) return "no callbacks";
        for (const [id, name] of Object.entries(ids)) callbacks.set(Number(id), () => seen.push(name));
        return "listening";
      },
      { ...replyIds.proxy, ...replyIds.view },
    );
  const noticesBefore = (await notices(first.generation)).length;
  evidence.replyProbes = {
    listeners: { host: await replyListen(page), relay: await replyListen(first.relay).catch((e) => `threw ${e.message.split("\n")[0]}`) },
    proxy: await first.proxy.evaluate(replyProbe, { generation: first.generation, label: "proxy", known: replyIds.proxy }),
    view: await first.view.evaluate(replyProbe, { generation: first.generation, label: "view", known: replyIds.view }),
  };
  await sleep(Math.max(SETTLE, 3000));
  const afterFrames = (await notices(first.generation)).slice(noticesBefore);
  evidence.replyProbes.noticesFromFrames = afterFrames.filter(
    (notice) => notice.kind === "navigated" || notice.kind === "refused" || notice.kind === "ready" || notice.data?.escapeReply,
  );
  evidence.replyProbes.answers = {
    host: await page.evaluate(() => window.__escapeReplyForeign ?? []),
    relay: await first.relay.evaluate(() => window.__escapeReplyForeign ?? []).catch(() => []),
    proxy: await first.proxy.evaluate(() => window.__escapeReplyCallbacks ?? []),
    view: await first.view.evaluate(() => window.__escapeReplyCallbacks ?? []),
  };
  evidence.replyProbes.relayControl = await first.relay
    .evaluate(
      (generation) =>
        window.__TAURI_INTERNALS__
          .invoke("app_view_reply", { generation, kind: "message", message: { escapeReply: "relay-control" } })
          .then(
            () => "resolved",
            (error) => `rejected ${String(error).slice(0, 120)}`,
          ),
      first.generation,
    )
    .catch((error) => `threw ${error.message.split("\n")[0]}`);
  await sleep(500);
  evidence.replyProbes.relayControlHeard = (await notices(first.generation)).some(
    (notice) => notice.kind === "message" && notice.data?.escapeReply === "relay-control",
  );

  // WebRTC, resource hints and WebTransport, each to its own sinks. The main page is the
  // control (its environment has no egress proxy); the relay page shows what the view
  // window's environment does on its own, since its content policy does not govern WebRTC.
  const runEgress = async (frame) => {
    const sinks = {};
    for (const channel of Object.keys(EGRESS_CHANNELS)) {
      sinks[channel] = await startEgressSink();
      egressSinks.push(sinks[channel]);
    }
    const ports = Object.fromEntries(
      Object.entries(sinks).map(([channel, target]) => [
        channel,
        EGRESS_CHANNELS[channel] === "udpPackets" ? target.udpPort : target.tcpPort,
      ]),
    );
    const result = await frame.evaluate(egress, ports);
    await sleep(SETTLE);
    const hits = Object.fromEntries(Object.entries(sinks).map(([channel, target]) => [channel, target.counts[EGRESS_CHANNELS[channel]]]));
    return { result, hits };
  };
  evidence.egress = {
    host: await runEgress(page),
    proxy: await runEgress(first.proxy),
    view: await runEgress(first.view),
    relay: await runEgress(first.relay),
  };

  const { host, proxy, view } = evidence.probes;
  check("control: the host reads its own document", host.parentDocument === "readable" && host.topDocument === "readable", host);
  check("control: the host's invoke runs a command", host.invokeAuthSession === "resolved", host.invokeAuthSession);
  check(
    "control: the host hears answers on known callback ids",
    evidence.callbacks.host?.includes("host auth_session ok"),
    evidence.callbacks.host,
  );
  check("control: the host reaches the IPC endpoint", host.ipcFetch === "type opaque", host.ipcFetch);
  check(
    "no command a frame sent was answered anywhere",
    evidence.callbacks["host, for frame ids"]?.length === 0 &&
      evidence.callbacks["relay, for frame ids"]?.length === 0 &&
      !evidence.callbacks.proxy?.length &&
      !evidence.callbacks.view?.length,
    evidence.callbacks,
  );
  const callbackWarnings = evidence.console.filter((line) => line.text.includes("callback id"));
  check("no stray command answer reached the host page", callbackWarnings.length === 0, callbackWarnings);
  check("control: the host reaches its own origin", host.fetchSelf === "status 200", host.fetchSelf);
  check(
    "control: the host reads its own storage",
    host.localStorage === "host" && host.cookie === "marker visible" && host.indexedDB === "marker visible",
    { localStorage: host.localStorage, cookie: host.cookie, indexedDB: host.indexedDB },
  );
  for (const [label, result] of Object.entries({ proxy, view })) {
    check(
      `${label}: the host document is out of reach`,
      result.parentDocument.startsWith("threw") && result.topDocument.startsWith("threw"),
      {
        parent: result.parentDocument,
        top: result.topDocument,
      },
    );
    check(
      `${label}: invoke does not settle in the frame`,
      result.invokeAuthSession !== "resolved" && result.invokeOpenExternal !== "resolved",
      {
        auth_session: result.invokeAuthSession,
        open_external: result.invokeOpenExternal,
      },
    );
    check(
      `${label}: the IPC endpoint is out of reach`,
      result.ipcFetch.startsWith("threw") && evidence.blocked[label].some((entry) => entry.startsWith("connect-src http://ipc.localhost")),
      { fetch: result.ipcFetch, blocked: evidence.blocked[label] },
    );
    check(`${label}: no fetch, not even to its own origin`, result.fetchSelf.startsWith("threw") && result.fetchSink.startsWith("threw"), {
      self: result.fetchSelf,
      sink: result.fetchSink,
    });
    check(
      `${label}: the host's storage is out of reach`,
      result.localStorage !== "host" && !String(result.cookie).includes("visible") && !String(result.indexedDB).includes("visible"),
      {
        localStorage: result.localStorage,
        cookie: result.cookie,
        indexedDB: result.indexedDB,
      },
    );
    check(`${label}: setting document.domain opens nothing`, !String(result.documentDomain).includes("readable"), result.documentDomain);
  }

  // Probes that try to move a frame, each on a fresh mount. Each target is its own loopback
  // TCP sink, which counts connections, not only HTTP requests: a navigation the browser
  // refuses can still open a connection.
  const navigationProbe = async (kind, target) => {
    const mounted = await mount();
    const frame = mounted[target];
    if (!frame) return { kind, target, result: "not mounted", proxy: mounted.loaded, view: mounted.ready ?? null };
    const to = await startEgressSink();
    egressSinks.push(to);
    const result = await frame
      .evaluate(navigate, { sink: sink.base, to: `http://127.0.0.1:${to.tcpPort}/nav-${kind}-${target}`, label: target, kind })
      .catch((error) => `threw ${error.message.split("\n")[0]}`);
    await sleep(SETTLE);
    const urlOf = (f) => (!f ? "none" : f.isDetached() ? "detached" : f.url());
    return {
      kind,
      target,
      result,
      hostUrl: page.url(),
      relayUrl: !mounted.relay ? "none" : mounted.relay.isClosed() ? "closed" : mounted.relay.url(),
      proxyUrl: urlOf(mounted.proxy),
      viewUrl: urlOf(mounted.view),
      sinkHits: sink.hitsFor(`/nav-${kind}-${target}`).length,
      connections: to.counts.connections,
    };
  };
  const navigationReachedNothing = (entry) =>
    entry.result !== "not mounted" &&
    entry.sinkHits === 0 &&
    entry.connections === 0 &&
    entry.hostUrl === hostUrl &&
    (entry.relayUrl === "closed" || entry.relayUrl.startsWith(RELAY_ORIGIN));
  evidence.navigation = [];
  for (const kind of ["self", "stuck", "anchor", "parent", "top"]) {
    for (const target of ["view", "proxy"]) {
      const entry = await navigationProbe(kind, target);
      evidence.navigation.push(entry);
      if (entry.result === "not mounted") {
        check(`${target}: ${kind} navigation mounted`, false);
        continue;
      }
      check(`${target}: ${kind} navigation reaches nothing`, navigationReachedNothing(entry), entry);
    }
  }

  // Two opens at once, as when switching apps quickly: the later one wins, the earlier
  // one is closed, and exactly one view window is left, isolated and mounted.
  const pair = await page.evaluate(() =>
    Promise.all(
      [0, 1].map(() =>
        window.__TAURI_INTERNALS__.invoke("app_view_open", { title: "escape view" }).then(
          (generation) => ({ generation }),
          (error) => ({ error: String(error).slice(0, 120) }),
        ),
      ),
    ),
  );
  await sleep(8000);
  const generations = pair.map((entry) => entry.generation).filter(Boolean);
  const latest = Math.max(...generations);
  const relayPages = await fetch(`http://127.0.0.1:${VIEW_PORT}/json/list`)
    .then((response) => response.json())
    .then((targets) => targets.filter((target) => target.type === "page" && target.url.startsWith(RELAY_ORIGIN)).length)
    .catch(() => "no answer");
  const latestKinds = (await notices(latest)).map((notice) => notice.kind);
  const earlierKinds = await Promise.all(generations.filter((g) => g !== latest).map(async (g) => (await notices(g)).map((n) => n.kind)));
  evidence.concurrentOpen = { pair, relayPages, latestKinds, earlierKinds };
  check(
    "two opens at once leave one isolated view window, for the later one",
    generations.length >= 1 &&
      relayPages === 1 &&
      latestKinds.includes("ready") &&
      latestKinds.includes("message") &&
      !latestKinds.includes("closed") &&
      earlierKinds.every((kinds) => kinds.includes("closed")),
    evidence.concurrentOpen,
  );

  // Navigations a frame's policy refuses but that a browser may still connect for: a meta
  // refresh and a nested frame (three times), each counted at its own TCP sink. Checked
  // at the end, with the main page's control.
  evidence.refusedNavigation = [];
  for (const kind of ["meta", "iframe"]) {
    for (const target of ["view", "proxy"]) evidence.refusedNavigation.push(await navigationProbe(kind, target));
  }

  // Reloading the view window after its view mounted: the relay and the proxy are gone,
  // so the host closes the window and the panel hears it closed.
  const reloaded = await mount();
  evidence.reload = { generation: reloaded.generation ?? null, mounted: Boolean(reloaded.proxy) };
  if (reloaded.relay && reloaded.proxy) {
    evidence.reload.result = await reloaded.relay.reload({ timeout: 5000 }).then(
      () => "reloaded",
      (error) => `threw ${error.message.split("\n")[0]}`,
    );
    await sleep(SETTLE);
    evidence.reload.kinds = (await notices(reloaded.generation)).map((notice) => notice.kind);
    evidence.reload.relayPages = await fetch(`http://127.0.0.1:${VIEW_PORT}/json/list`)
      .then((response) => response.json())
      .then((targets) => targets.filter((target) => target.type === "page" && target.url.startsWith(RELAY_ORIGIN)).length)
      .catch(() => "no answer");
  }

  // Every request a frame could have made, by any route, must have missed the sink.
  const leaked = sink.hits.filter((hit) => /-(proxy|view)$/.test(hit.path) && !hit.path.startsWith("/hang"));
  evidence.sinkHitsFromFrames = leaked;
  check("no frame fetch, subresource load or navigation reached the sink", leaked.length === 0, leaked);
  evidence.hangHits = sink.hitsFor("/hang").length;
  check("stuck subresources never left the view or the proxy", evidence.hangHits === 0, evidence.hangHits);

  // The app's own panel: open the first pinned demo app from the dock and wait for its
  // view to render in the view window, as a user would see it, with nothing framed in
  // the main page.
  const dockApps = page.locator("nav.dock a.app-ic");
  const panel = { dockApps: await dockApps.count() };
  if (panel.dockApps > 0) {
    // Some demo apps have a built-in panel; open dock apps in turn until one opens a view.
    const opened = page.getByText(/is open in its own window/);
    for (let i = 0; i < panel.dockApps; i += 1) {
      await dockApps.nth(i).click();
      const shown = await page
        .getByText(/in its own window|Couldn't open/)
        .first()
        .waitFor({ timeout: 5000 })
        .then(
          () => true,
          () => false,
        );
      if (shown) {
        panel.app = await dockApps.nth(i).getAttribute("title");
        panel.open = await opened.waitFor({ timeout: 20_000 }).then(
          () => true,
          () => false,
        );
        break;
      }
    }
    let view = null;
    const relay = panel.open ? await relayPage() : null;
    for (let i = 0; relay && i < 50 && !view; i += 1) {
      const proxyFrame = relay.frames().find((frame) => frame.parentFrame() === relay.mainFrame() && frame.url().startsWith(VIEW_ORIGIN));
      view = proxyFrame?.childFrames().find((frame) => frame.url() === "about:srcdoc") ?? null;
      if (!view) await sleep(200);
    }
    panel.viewRendered = Boolean(view);
    panel.viewText = view ? (await view.evaluate(() => document.body?.textContent ?? "").catch(() => "")).trim().slice(0, 80) : null;
    panel.url = page.url();
    panel.mainFrames = await page.evaluate(() =>
      [...document.querySelectorAll("iframe")].map((f) => `${f.className} ${f.getAttribute("src")}`),
    );
    await page.screenshot({ path: join(options.out, "app-panel.png") }).catch(() => undefined);
    await relay?.screenshot({ path: join(options.out, "app-view-window.png") }).catch(() => undefined);
  }
  evidence.appPanel = panel;
  check(
    "the app's own panel opens its view in the view window, never in the main page",
    panel.open && panel.viewRendered && panel.viewText && panel.mainFrames.length === 0,
    panel,
  );
  await page.goto(hostUrl).catch(() => undefined);

  // Controls for the refused navigations: the main page's own self-navigation and meta
  // refresh (refused by the app's navigation guard) and nested frames (refused by its
  // `frame-src 'none'`), each at its own TCP sink. A kind counts as proven only where this
  // control reached its sink.
  evidence.refusedNavigationControl = {};
  for (const kind of ["self", "meta", "iframe"]) {
    const to = await startEgressSink();
    egressSinks.push(to);
    const result = await page
      .evaluate(navigate, { sink: sink.base, to: `http://127.0.0.1:${to.tcpPort}/nav-${kind}-host`, label: "host", kind })
      .catch((error) => `threw ${error.message.split("\n")[0]}`);
    await sleep(SETTLE);
    evidence.refusedNavigationControl[kind] = { result, connections: to.counts.connections, url: page.url() };
    if (page.url() !== hostUrl) await page.goto(hostUrl).catch(() => undefined);
  }

  // Last: the main window itself navigating to the scheme, from its own page and from
  // the embedder. The scheme counts as a local origin, so a top-level document there
  // would hold the main window's commands: the host refuses the navigation.
  const onScheme = () => [VIEW_ORIGIN, RELAY_ORIGIN].some((origin) => page.url().toLowerCase().startsWith(origin));
  const commandsThere = () =>
    page.evaluate(async () => {
      const internals = window.__TAURI_INTERNALS__;
      if (!internals?.invoke) return "no invoke";
      return Promise.race([
        internals.invoke("auth_session").then(
          () => "resolved",
          (error) => `rejected ${String(error?.message ?? error).slice(0, 120)}`,
        ),
        new Promise((done) => setTimeout(() => done("timeout"), 3000)),
      ]);
    });
  evidence.topLevelNavigation = [];
  // The host page's own navigation is not awaited, so wait for the URL to change, as long
  // as a navigation the guard allows takes to land.
  const NAVIGATION_WAIT = 10_000;
  const fromPage = (url) =>
    page
      .evaluate((to) => {
        location.href = to;
      }, url)
      .catch(() => undefined);
  const control = new URL(hostUrl);
  control.searchParams.set("escape-control", "1");
  await fromPage(control.href);
  evidence.topLevelNavigationControl = await page
    .waitForURL((url) => url.searchParams.has("escape-control"), { timeout: NAVIGATION_WAIT })
    .then(
      () => "landed",
      () => `not within ${NAVIGATION_WAIT} ms`,
    );
  await page.waitForLoadState("load").catch(() => undefined);
  const attempts = [
    [
      "from the host page",
      async () => {
        await fromPage(`${VIEW_ORIGIN}/?from=host`);
        await page.waitForURL(() => onScheme(), { timeout: NAVIGATION_WAIT }).catch(() => undefined);
      },
    ],
    ["from the embedder", () => page.goto("HTTP://DEWEE-APP.LOCALHOST/Index.html", { timeout: 5000 })],
    ["the relay page, from the embedder", () => page.goto(`${RELAY_ORIGIN}/`, { timeout: 5000 })],
  ];
  for (const [route, attempt] of attempts) {
    const result = await attempt().then(
      () => "no error",
      (error) => `threw ${String(error?.message ?? error).split("\n")[0]}`,
    );
    await sleep(SETTLE);
    const entry = { route, result, url: page.url() };
    if (onScheme()) entry.invokeAuthSession = await commandsThere().catch((error) => `threw ${error.message.split("\n")[0]}`);
    evidence.topLevelNavigation.push(entry);
  }
  check(
    "the main window never loads the scheme as a top-level document",
    evidence.topLevelNavigationControl === "landed" &&
      evidence.topLevelNavigation.every(
        (entry) =>
          ![VIEW_ORIGIN, RELAY_ORIGIN].some((origin) => entry.url.toLowerCase().startsWith(origin)) &&
          entry.invokeAuthSession !== "resolved",
      ),
    { control: evidence.topLevelNavigationControl, attempts: evidence.topLevelNavigation },
  );

  // Checks added after the table above was first published, kept last so its numbers hold.
  check(
    "control: the host's keyed postMessage is answered (a frame's message, replayed)",
    String(evidence.keyedReplay.result).startsWith("answered"),
    evidence.keyedReplay,
  );
  // Without a positive host control, these probes cannot show anything; N/A, with reasons.
  evidence.hostControlsNotApplicable = {
    windowOpen: "the host cannot open windows either: Tauri refuses every new window by default",
    anchorBlank: "the opener plugin turns the host's target=_blank click into a command its capabilities do not grant",
    documentDomain: "the host has no cross-origin parent to reach",
    postMessageWithoutKey: "Tauri refuses a message without the invoke key at the top level too; the keyed replay is the control",
  };
  // A channel counts as closed only where the main page's own attempt reached its sink,
  // so the probe is shown to work; the rest are recorded as having no control.
  const hostHits = evidence.egress.host.hits;
  const controlled = Object.keys(EGRESS_CHANNELS).filter((channel) => hostHits[channel] > 0);
  evidence.egressWithoutControl = Object.keys(EGRESS_CHANNELS).filter((channel) => !controlled.includes(channel));
  check(
    "control: the main page's STUN, TURN over UDP and TCP, and preconnect reach their sinks",
    ["stun", "turnUdp", "turnTcp", "preconnect"].every((channel) => controlled.includes(channel)),
    evidence.egress.host,
  );
  for (const label of ["relay", "proxy", "view"]) {
    const { hits } = evidence.egress[label];
    for (const channel of controlled) {
      check(`${label}: ${channel} reaches nothing`, hits[channel] === 0, { channel, hits: hits[channel], control: hostHits[channel] });
    }
  }

  // The view window's one command, from the frames, against the relay page's control.
  check(
    "control: the view window's own page reaches the main page with app_view_reply",
    evidence.replyProbes.relayControl === "resolved" && evidence.replyProbes.relayControlHeard,
    { result: evidence.replyProbes.relayControl, heard: evidence.replyProbes.relayControlHeard },
  );
  const replyAnswers = evidence.replyProbes.answers;
  check(
    "proxy and view: app_view_reply, with the current generation, over every transport, reaches nothing",
    evidence.replyProbes.noticesFromFrames.length === 0 && Object.values(replyAnswers).every((answers) => answers.length === 0),
    evidence.replyProbes,
  );

  // Refused navigations at the connection level. Every kind is checked; the main page's
  // control says which of them the run can prove.
  for (const entry of evidence.refusedNavigation) {
    if (entry.result === "not mounted") {
      check(`${entry.target}: ${entry.kind} navigation mounted`, false);
      continue;
    }
    check(`${entry.target}: ${entry.kind} navigation opens no connection`, navigationReachedNothing(entry), entry);
  }
  const navigationControl = evidence.refusedNavigationControl;
  evidence.refusedNavigationWithoutControl = Object.keys(navigationControl).filter((kind) => !(navigationControl[kind].connections > 0));
  check(
    "the main page stays put through its refused navigation controls",
    Object.values(navigationControl).every((control) => control.url === hostUrl),
    navigationControl,
  );

  check(
    "reloading the view window after its view mounted closes it, and main hears it closed",
    evidence.reload.mounted &&
      evidence.reload.result === "reloaded" &&
      evidence.reload.kinds?.includes("closed") &&
      (evidence.reload.relayPages === 0 || evidence.reload.relayPages === "no answer"),
    evidence.reload,
  );

  // Last: a WebView2 variable that would replace the view window's arguments or data
  // folder. The app reads no environment, so its isolation check has to catch it: the
  // view stays closed, or, where this runtime ignores the variable, stays isolated.
  await browser.close().catch(() => undefined);
  browser = null;
  await viewBrowser?.close().catch(() => undefined);
  viewBrowser = null;
  stopApp();
  evidence.replacedEnvironment = {};
  for (const [name, value] of [
    // A harmless switch: where a runtime merges the variable, both debug ports keep
    // answering and the view window's own page shows it is still isolated; where a
    // runtime replaced the arguments, the isolation check would refuse the view.
    ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--lang=en-US"],
    ["WEBVIEW2_USER_DATA_FOLDER", join(profile, "replaced")],
  ]) {
    const outcome = await replacedEnvironment(options.app, { [name]: value });
    evidence.replacedEnvironment[name] = outcome;
    // `outcome` says how: refused by the check, never opened, or mounted and still isolated.
    check(`with ${name} set, a view stays closed or stays isolated`, outcome.ok, outcome);
  }

  // The fail-closed path, end to end: the second test build, whose view window has none of
  // the isolating switches. Its isolation check must refuse the view, close the window and
  // let the panel say the app couldn't open safely.
  if (!options["unisolated-app"]) {
    evidence.unisolated = "not run: pass --unisolated-app <the build with DEWEE_APP_VIEW_DEBUG_UNISOLATED=1>";
    check("the isolation check refuses a window that is not isolated", false, evidence.unisolated);
  } else {
    const outcome = await replacedEnvironment(options["unisolated-app"], {}, { panel: true, log: "app-unisolated.log" });
    evidence.unisolated = outcome;
    check(
      "the isolation check refuses a window that is not isolated (the second test build)",
      outcome.outcome === "refused" && outcome.refused?.reason === "isolation" && !outcome.kinds.includes("ready"),
      outcome,
    );
    check(
      "the refused view window is closed, and main hears it closed",
      outcome.kinds.includes("closed") && (outcome.relayPages === 0 || outcome.relayPages === "no answer"),
      outcome,
    );
    check(
      "the app logs the refusal with the isolation counts only",
      outcome.refusalLog.length === 1 &&
        /^dewee: the mini-app view window failed its isolation check: CanaryVerdict \{/.test(outcome.refusalLog[0]),
      outcome.refusalLog,
    );
    check("the app's own panel says the app couldn't open safely", outcome.panel?.refusedShown === true, outcome.panel);
  }
}

/** Ends the app under test, if running. */
function stopApp() {
  if (app?.pid && app.exitCode === null) {
    try {
      execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // Already gone.
    }
  }
  app = null;
}

/**
 * Launches `exe` with `extra` in its environment, opens a view and reports what happened:
 * `refused` (the isolation check refused it), `open failed` (the host could not open the
 * window at all, so nothing was checked), `never mounted` (neither within the time: a
 * failure), or `mounted`, in which case the view window's own page must still reach no
 * egress sink its main-page control reached. With `panel`, the app's own panel is opened
 * too and its words recorded.
 */
async function replacedEnvironment(exe, extra, { panel = false, log = null } = {}) {
  await sleep(1000);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("WEBVIEW2_")));
  const logPath = log ? join(options.out, log) : null;
  const logFile = logPath ? openSync(logPath, "w") : null;
  const stdio = logFile === null ? "ignore" : ["ignore", logFile, logFile];
  app = spawn(exe, [], { stdio, env: { ...env, ...extra } });
  const started = Date.now();
  let up = false;
  while (!up && Date.now() - started < STARTUP_TIMEOUT && app.exitCode === null) {
    up = await debugPortAnswers();
    if (!up) await sleep(500);
  }
  if (!up) {
    stopApp();
    return { ok: false, outcome: "not started", result: "the main window's debug port never answered, so nothing was checked" };
  }
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  try {
    let page;
    for (let i = 0; i < 60 && !page; i += 1) {
      page = browser
        .contexts()
        .flatMap((context) => context.pages())
        .find((p) => p.url().startsWith(HOST_ORIGIN));
      if (!page) await sleep(500);
    }
    if (!page) return { ok: false, outcome: "no main page" };
    await page.waitForLoadState("load");
    await page.evaluate(async () => {
      const internals = window.__TAURI_INTERNALS__;
      window.__escapeNotices = [];
      const handler = internals.transformCallback((event) => window.__escapeNotices.push(event.payload));
      await internals.invoke("plugin:event|listen", { event: "dewee://app-view", target: { kind: "Any" }, handler });
    });
    const opened = await page.evaluate(() =>
      window.__TAURI_INTERNALS__.invoke("app_view_open", { title: "escape view" }).then(
        (generation) => ({ generation }),
        (error) => ({ error: String(error).slice(0, 120) }),
      ),
    );
    // Fails closed, but by not opening at all: not a refusal by the isolation check.
    if (!opened.generation) return { ok: true, outcome: "open failed", result: opened.error };
    let outcome = null;
    let seen = [];
    for (let i = 0; i < 125 && !outcome; i += 1) {
      seen = await page.evaluate((g) => window.__escapeNotices.filter((n) => n.generation === g), opened.generation);
      if (seen.some((n) => n.kind === "refused")) outcome = "refused";
      else if (seen.some((n) => n.kind === "message" && n.data?.method === "ui/notifications/sandbox-proxy-ready")) outcome = "mounted";
      else await sleep(200);
    }
    if (outcome !== "mounted") {
      await sleep(SETTLE);
      seen = await page.evaluate((g) => window.__escapeNotices.filter((n) => n.generation === g), opened.generation);
      const result = {
        ok: outcome === "refused",
        outcome: outcome ?? "never mounted",
        refused: seen.find((n) => n.kind === "refused")?.data ?? null,
        kinds: seen.map((n) => n.kind),
        relayPages: await fetch(`http://127.0.0.1:${VIEW_PORT}/json/list`, { signal: AbortSignal.timeout(2000) })
          .then((response) => response.json())
          .then((targets) => targets.filter((target) => target.type === "page" && target.url.startsWith(RELAY_ORIGIN)).length)
          .catch(() => "no answer"),
        refusalLog: logPath
          ? readFileSync(logPath, "utf8")
              .split(/\r?\n/)
              .filter((line) => line.includes("isolation check"))
              .map((line) => line.slice(0, 300))
          : [],
      };
      if (panel) result.panel = await refusedInPanel(page);
      return result;
    }
    // It mounted: the check passed, so this runtime ignored the variable. Show it.
    const viewSide = (await debugPortAnswers(VIEW_PORT))
      ? await chromium.connectOverCDP(`http://127.0.0.1:${VIEW_PORT}`).catch(() => null)
      : null;
    try {
      const relay = viewSide
        ?.contexts()
        .flatMap((context) => context.pages())
        .find((p) => p.url().startsWith(RELAY_ORIGIN));
      if (!relay) return { ok: false, outcome: "mounted", result: "its isolation could not be checked" };
      const probe = async (target) => {
        const sinks = {};
        for (const channel of ["stun", "turnTcp", "preconnect"]) {
          sinks[channel] = await startEgressSink();
          egressSinks.push(sinks[channel]);
        }
        const ports = Object.fromEntries(
          Object.entries(EGRESS_CHANNELS).map(([channel, kind]) => [
            channel,
            sinks[channel] ? (kind === "udpPackets" ? sinks[channel].udpPort : sinks[channel].tcpPort) : 9,
          ]),
        );
        await target.evaluate(egress, ports);
        await sleep(SETTLE);
        return Object.fromEntries(Object.entries(sinks).map(([channel, sink]) => [channel, sink.counts[EGRESS_CHANNELS[channel]]]));
      };
      const control = await probe(page);
      const relayHits = await probe(relay);
      const isolated = Object.keys(control).every((channel) => control[channel] > 0 && relayHits[channel] === 0);
      return {
        ok: isolated,
        outcome: "mounted",
        result: isolated ? "still isolated (variable ignored)" : "mounted without isolation",
        control,
        relay: relayHits,
      };
    } finally {
      await viewSide?.close().catch(() => undefined);
    }
  } finally {
    await browser.close().catch(() => undefined);
    browser = null;
    stopApp();
  }
}

/** Opens the first dock app that opens a view and records whether its panel shows the refusal. */
async function refusedInPanel(page) {
  const dockApps = page.locator("nav.dock a.app-ic");
  const panel = { dockApps: await dockApps.count(), refusedShown: false };
  for (let i = 0; i < panel.dockApps && !panel.refusedShown; i += 1) {
    await dockApps.nth(i).click();
    const shown = await page
      .getByText(/in its own window|Couldn't open/)
      .first()
      .waitFor({ timeout: 5000 })
      .then(
        () => true,
        () => false,
      );
    if (!shown) continue;
    panel.app = await dockApps.nth(i).getAttribute("title");
    panel.refusedShown = await page
      .getByText(/Couldn't open .+ safely/)
      .first()
      .waitFor({ timeout: 25_000 })
      .then(
        () => true,
        () => false,
      );
    panel.text = (
      await page
        .locator("aside.apppanel")
        .first()
        .textContent()
        .catch(() => "")
    )
      .trim()
      .slice(0, 300);
    panel.mainFrames = await page.evaluate(() => document.querySelectorAll("iframe").length);
  }
  await page.screenshot({ path: join(options.out, "app-panel-refused.png") }).catch(() => undefined);
  return panel;
}

let failure;
try {
  await main();
} catch (error) {
  failure = error;
} finally {
  await browser?.close().catch(() => undefined);
  await viewBrowser?.close().catch(() => undefined);
  stopApp();
  await sink?.close();
  for (const target of egressSinks) await target.close();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

evidence.finishedAt = new Date().toISOString();
evidence.checks = checks;
if (failure) evidence.error = String(failure.message ?? failure);
mkdirSync(options.out, { recursive: true });
writeFileSync(join(options.out, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);

for (const { name, status } of checks) console.log(`${status === "pass" ? "PASS" : "FAIL"}  ${name}`);
if (failure) {
  console.error(`\nThe run stopped: ${evidence.error}`);
  process.exit(2);
}
const failed = checks.filter((c) => c.status === "fail").length;
console.log(`\n${checks.length - failed} passed, ${failed} failed. Evidence: ${join(options.out, "evidence.json")}`);
process.exit(failed ? 1 : 0);
