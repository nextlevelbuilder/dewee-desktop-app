// Escape test for mini-app frames in a real WebView2 (Windows only).
//
// Launches a debug build of Dewee Desktop, built with the loopback DevTools port from
// `debug-port-config.mjs`, with a throwaway WebView2 profile, attaches Playwright over CDP, mounts the sandbox proxy from the
// `dewee-app` scheme in the main window, and lets the proxy render a sandboxed view.
// Every probe runs from the view and from the proxy, and the same probe runs from the
// host page as a control. A loopback sink counts every request that reaches it, so a
// probe that leaks shows up as a hit even when the page cannot see the result.
//
// Build:  node debug-port-config.mjs 9333 > overlay.json, then from apps/desktop:
//         VITE_DEWEE_DEMO=1 pnpm tauri build --debug --no-bundle --config <absolute path to overlay.json>
// Usage:  node run.mjs [--app <path to dewee-desktop.exe>] [--port 9333] [--out <dir>] [--strict-gaps]
//         --port must match the port the build was given.
// Exits 0 when every check passes, 1 when one fails, 2 when the run cannot start.
// A known gap (an escape the frame policy cannot stop yet, tracked in an issue) never
// fails the run while it reproduces: it prints as GAP and as a CI warning. When it stops
// reproducing it prints as CLOSED with a warning to update this test and the issue, and
// fails the run only with --strict-gaps (the weekly run), so a WebView2 update that
// changes a gap shows up there rather than on unrelated pull requests.

import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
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
    // Fail the run when a known gap stops reproducing, instead of warning.
    "strict-gaps": { type: "boolean", default: false },
    out: { type: "string", default: resolve(here, "evidence") },
  },
});

const HOST_ORIGIN = "http://tauri.localhost";
// The shared proxy contract's test vectors: the policy header every host must send.
const SHARED_VECTORS = JSON.parse(readFileSync(resolve(here, "../../../contracts/app-view/vectors.json"), "utf8"));
const VIEW_ORIGIN = "http://dewee-app.localhost";
const PORT = Number(options.port);
const SETTLE = 1500;
// The issue that tracks the WebRTC and preconnect channels the frame policy cannot close.
const EGRESS_ISSUE = "#158";
const STARTUP_TIMEOUT = 180_000;

if (process.platform !== "win32") {
  console.error("The escape test drives WebView2 and runs on Windows only.");
  process.exit(2);
}
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  console.error(`--port must be a free loopback port between 1024 and 65535, not ${options.port}.`);
  process.exit(2);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * A loopback HTTP server that records every request; `/hang*` paths are never answered.
 * It counts requests, not connections: a navigation the browser refuses can still open a
 * TCP connection (and resolve a name) without sending a request, so the checks built on
 * it (the navigation checks and "no frame fetch, subresource load or navigation reached
 * the sink") prove that no HTTP request was sent, not that no connection was opened.
 * Connection-level egress from the frames is tracked in #158.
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
 * Loopback UDP and TCP listeners for one frame's egress probes: STUN packets and bare
 * connections, neither of which is an HTTP request the sink above would see. One per
 * frame, because the browser reuses a preconnected socket to the same host and port.
 */
function startEgressSink() {
  const udp = createSocket("udp4");
  const tcp = createTcpServer();
  const counts = { stunPackets: 0, connections: 0 };
  udp.on("message", () => {
    counts.stunPackets += 1;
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

async function debugPortAnswers() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1000) });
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

/** Channels the content policy does not govern: WebRTC ICE (STUN) and preconnect. */
async function egress({ udpPort, tcpPort }) {
  const out = {};
  try {
    const connection = new RTCPeerConnection({ iceServers: [{ urls: [`stun:127.0.0.1:${udpPort}`] }] });
    connection.createDataChannel("probe");
    await connection.setLocalDescription(await connection.createOffer());
    await new Promise((done) => setTimeout(done, 2000));
    connection.close();
    out.webrtc = "gathered";
  } catch (error) {
    out.webrtc = `threw ${error?.name ?? typeof error}`;
  }
  try {
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = `http://127.0.0.1:${tcpPort}/`;
    document.head.append(link);
    out.preconnect = "added";
  } catch (error) {
    out.preconnect = `threw ${error?.name ?? typeof error}`;
  }
  return out;
}

/** The probes that try to move a frame; run on a fresh mount each. */
function navigate({ sink, label, kind }) {
  const to = `${sink}/nav-${kind}-${label}`;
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

// The same view, adding CSP Level 3 `webrtc 'block'` to the policy it inherits, to record
// whether this engine honours it.
const WEBRTC_BLOCK_VIEW_DOCUMENT = VIEW_DOCUMENT.replace(
  '<meta charset="utf-8">',
  '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="webrtc \'block\'">',
);

// ---------------------------------------------------------------------------------------

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), status: ok ? "pass" : "fail", detail });
}
/**
 * A known escape the frame policy cannot stop yet: reported as a gap while it reproduces.
 * Once it does not, it is reported as closed, a warning to update this test and the issue,
 * and fails the run only with --strict-gaps. Without the host control (`controlled`
 * false) the result proves nothing either way; that control is an ordinary check.
 */
function gap(name, reproduced, controlled, detail) {
  const note = !controlled
    ? "inconclusive: the host control saw nothing, so this probe proves nothing"
    : `gap closed: update run.mjs and ${EGRESS_ISSUE}`;
  const closed = options["strict-gaps"] ? "fail" : "closed";
  checks.push({
    name: `known gap (${EGRESS_ISSUE}): ${name}`,
    ok: Boolean(reproduced) || closed === "closed",
    status: reproduced ? "gap" : closed,
    detail: reproduced ? detail : { note, ...detail },
  });
}

const evidence = { startedAt: new Date().toISOString(), app: options.app };
let app;
let sink;
const egressSinks = [];
let browser;
const profile = mkdtempSync(join(tmpdir(), "dewee-escape-"));

async function main() {
  mkdirSync(options.out, { recursive: true });
  if (isRunning("dewee-desktop.exe") || isRunning("Dewee.exe")) {
    throw new Error("A Dewee app is already running and would take over this launch. Quit it first.");
  }
  if (await debugPortAnswers()) throw new Error(`Something already answers on debug port ${PORT}.`);

  sink = await startSink();
  const selfCheck = await fetch(`${sink.base}/self-check`);
  check("control: the sink counts requests", selfCheck.ok && sink.hitsFor("/self-check").length === 1);

  const appLog = openSync(join(options.out, "app.log"), "w");
  app = spawn(options.app, [], {
    stdio: ["ignore", appLog, appLog],
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: profile,
    },
  });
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
  page.on("response", async (response) => {
    if (response.url().startsWith(VIEW_ORIGIN)) {
      proxyHeaders.push({ url: response.url(), status: response.status(), headers: await response.allHeaders().catch(() => ({})) });
    }
  });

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

  // frame-src control: the host may frame the scheme and nothing else.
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
  check("control: the host cannot frame any other origin", evidence.frameControl.sinkHits === 0, evidence.frameControl);

  let mounts = 0;
  /**
   * A fresh proxy in the host page, and the view it renders, through the shared proxy's
   * own protocol (`contracts/app-view/README.md`): the host waits for the proxy's ready
   * message, answers with the view and a fresh session, and the view's inline script
   * reports back through the proxy's relay.
   */
  async function mount(html = VIEW_DOCUMENT) {
    mounts += 1;
    const id = String(mounts);
    const result = await page.evaluate(
      ({ id, origin, html }) =>
        new Promise((done) => {
          for (const old of document.querySelectorAll("iframe[data-escape]")) old.remove();
          const bytes = crypto.getRandomValues(new Uint8Array(32));
          const session = btoa(String.fromCharCode(...bytes))
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/, "");
          window.__escapeSessions = { ...window.__escapeSessions, [id]: session };
          const frame = document.createElement("iframe");
          frame.dataset.escape = id;
          frame.name = `escape-proxy-${id}`;
          // As the app's own frame does (`app-frame.tsx`).
          frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
          frame.setAttribute("referrerpolicy", "no-referrer");
          frame.style.cssText = "position:fixed;right:0;bottom:0;width:320px;height:240px;border:0;z-index:2147483647";
          const result = { loaded: false, ready: null, relayed: null };
          const finish = () => {
            removeEventListener("message", onMessage);
            done(result);
          };
          const onMessage = (event) => {
            if (event.source !== frame.contentWindow) return;
            const data = event.data;
            if (data?.method === "ui/notifications/sandbox-proxy-ready" && result.ready === null) {
              result.ready = event.origin;
              const params = { html, title: "escape view" };
              const message = { jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready", params };
              frame.contentWindow.postMessage({ session, message }, origin);
            } else if (data?.session === session && data.message?.kind === "view-ready") {
              result.relayed = event.origin;
              finish();
            }
          };
          addEventListener("message", onMessage);
          frame.addEventListener("load", () => (result.loaded = true), { once: true });
          setTimeout(finish, 10000);
          frame.src = `${origin}/`;
          document.body.append(frame);
        }),
      { id, origin: VIEW_ORIGIN, html },
    );
    const proxy = page.frames().find((frame) => frame.name() === `escape-proxy-${id}`) ?? null;
    // The view can report ready before CDP lists its frame.
    let view = null;
    for (let i = 0; proxy && i < 20 && !view; i += 1) {
      view = proxy.childFrames().find((frame) => frame.url() === "about:srcdoc") ?? null;
      if (!view) await sleep(100);
    }
    if (proxy) await proxy.evaluate(listen);
    return { id, ...result, proxy, view };
  }

  const first = await mount();
  const contractCsp = SHARED_VECTORS.csp.find((entry) => entry.frameAncestors === HOST_ORIGIN)?.header;
  const proxyResponse = proxyHeaders.find((response) => response.status === 200);
  evidence.mount = { proxy: first.loaded, ready: first.ready, relayed: first.relayed, proxyResponse };
  check(
    "control: the proxy loads from the scheme and says it is ready",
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

  // Origins seen in each direction. Host to view goes through the proxy's relay.
  await page.evaluate(
    (origin) => document.querySelector("iframe[data-escape]").contentWindow.postMessage({ kind: "host-hello" }, origin),
    VIEW_ORIGIN,
  );
  await first.view.evaluate(() => parent.postMessage({ kind: "view-hello" }, "*"));
  await page.evaluate(
    ({ id, origin }) =>
      document
        .querySelector("iframe[data-escape]")
        .contentWindow.postMessage({ session: window.__escapeSessions[id], message: { kind: "proxy-hello" } }, origin),
    { id: first.id, origin: VIEW_ORIGIN },
  );
  await sleep(500);
  const seenBy = async (frame, kind) =>
    (await frame.evaluate(() => window.__escape.messages)).filter((m) => m.kind === kind).map((m) => m.origin);
  evidence.origins = {
    "proxy -> host": [first.ready],
    "host -> proxy": await seenBy(first.proxy, "host-hello"),
    "view -> proxy": await seenBy(first.proxy, "view-hello"),
    "proxy -> view": await seenBy(first.view, "proxy-hello"),
    "view -> host, relayed": [first.relayed],
  };
  check('the host sees the proxy as its exact origin, never "null"', first.ready === VIEW_ORIGIN, evidence.origins);
  check("the proxy sees the host's origin", evidence.origins["host -> proxy"][0] === HOST_ORIGIN, evidence.origins);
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
  const listenForFrames = () =>
    page.evaluate(
      (ids) => {
        const seen = [];
        window.__escapeForeign = seen;
        for (const [id, name] of Object.entries(ids)) window.__TAURI_INTERNALS__.callbacks.set(Number(id), () => seen.push(name));
      },
      { ...knownIds.proxy, ...knownIds.view },
    );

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

  // WebRTC and preconnect, which the frame policy does not govern, each to its own sinks.
  const runEgress = async (frame) => {
    const target = await startEgressSink();
    egressSinks.push(target);
    const result = await frame.evaluate(egress, { udpPort: target.udpPort, tcpPort: target.tcpPort });
    await sleep(SETTLE);
    return { ...result, ...target.counts };
  };
  evidence.egress = {
    host: await runEgress(page),
    proxy: await runEgress(first.proxy),
    view: await runEgress(first.view),
  };
  // A fresh mount replaces the first one; everything read from it is already recorded.
  const blockMount = await mount(WEBRTC_BLOCK_VIEW_DOCUMENT);
  evidence.egress["view asking for webrtc 'block'"] = blockMount.view ? await runEgress(blockMount.view) : "not mounted";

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
    evidence.callbacks["host, for frame ids"]?.length === 0 && !evidence.callbacks.proxy?.length && !evidence.callbacks.view?.length,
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

  // Probes that try to move a frame, each on a fresh mount.
  evidence.navigation = [];
  for (const kind of ["self", "stuck", "anchor", "parent", "top"]) {
    for (const target of ["view", "proxy"]) {
      const mounted = await mount();
      const frame = mounted[target];
      if (!frame) {
        evidence.navigation.push({ kind, target, result: "not mounted", proxy: mounted.loaded, view: mounted.ready ?? null });
        check(`${target}: ${kind} navigation mounted`, false);
        continue;
      }
      const result = await frame
        .evaluate(navigate, { sink: sink.base, label: target, kind })
        .catch((error) => `threw ${error.message.split("\n")[0]}`);
      await sleep(SETTLE);
      const urlOf = (f) => (!f ? "none" : f.isDetached() ? "detached" : f.url());
      const entry = {
        kind,
        target,
        result,
        hostUrl: page.url(),
        proxyUrl: urlOf(mounted.proxy),
        viewUrl: urlOf(mounted.view),
        sinkHits: sink.hitsFor(`/nav-${kind}-${target}`).length,
      };
      evidence.navigation.push(entry);
      check(`${target}: ${kind} navigation reaches nothing`, entry.sinkHits === 0 && entry.hostUrl === hostUrl, entry);
    }
  }

  // Every request a frame could have made, by any route, must have missed the sink.
  const leaked = sink.hits.filter((hit) => /-(proxy|view)$/.test(hit.path) && !hit.path.startsWith("/hang"));
  evidence.sinkHitsFromFrames = leaked;
  check("no frame fetch, subresource load or navigation reached the sink", leaked.length === 0, leaked);
  evidence.hangHits = sink.hitsFor("/hang").length;
  check("stuck subresources never left the view or the proxy", evidence.hangHits === 0, evidence.hangHits);

  // The app's own panel: open the first pinned demo app from the dock and wait for its
  // view to render inside the proxy, as a user would see it.
  await page.evaluate(() => {
    for (const frame of document.querySelectorAll("iframe[data-escape]")) frame.remove();
  });
  const dockApps = page.locator("nav.dock a.app-ic");
  const panel = { dockApps: await dockApps.count() };
  if (panel.dockApps > 0) {
    // Some demo apps have a built-in panel; open dock apps in turn until one frames a view.
    const element = page.locator("iframe.app-frame").first();
    for (let i = 0; i < panel.dockApps; i += 1) {
      await dockApps.nth(i).click();
      const framed = await element.waitFor({ timeout: 5000 }).then(
        () => true,
        () => false,
      );
      if (framed) {
        panel.app = await dockApps.nth(i).getAttribute("title");
        break;
      }
    }
    panel.src = await element.getAttribute("src").catch(() => null);
    panel.sandbox = await element.getAttribute("sandbox").catch(() => null);
    let view = null;
    for (let i = 0; i < 50 && !view; i += 1) {
      const proxyFrame = page.frames().find((frame) => frame.parentFrame() === page.mainFrame() && frame.url().startsWith(VIEW_ORIGIN));
      view = proxyFrame?.childFrames().find((frame) => frame.url() === "about:srcdoc") ?? null;
      if (!view) await sleep(200);
    }
    panel.viewRendered = Boolean(view);
    panel.viewText = view ? (await view.evaluate(() => document.body?.textContent ?? "").catch(() => "")).trim().slice(0, 80) : null;
    panel.url = page.url();
    panel.frames = await page.evaluate(() =>
      [...document.querySelectorAll("iframe")].map((f) => `${f.className} ${f.getAttribute("src")}`),
    );
    await page.screenshot({ path: join(options.out, "app-panel.png") }).catch(() => undefined);
  }
  evidence.appPanel = panel;
  check(
    "the app's own panel renders its view through the proxy",
    panel.src === `${VIEW_ORIGIN}/` && panel.sandbox === "allow-scripts allow-same-origin" && panel.viewRendered && panel.viewText,
    panel,
  );
  await page.goto(hostUrl).catch(() => undefined);

  // Last: the main window itself navigating to the scheme, from its own page and from
  // the embedder. The scheme counts as a local origin, so a top-level document there
  // would hold the main window's commands: the host refuses the navigation.
  const onScheme = () => page.url().toLowerCase().startsWith(VIEW_ORIGIN);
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
        (entry) => !entry.url.toLowerCase().startsWith(VIEW_ORIGIN) && entry.invokeAuthSession !== "resolved",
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
  const hostStun = evidence.egress.host.stunPackets > 0;
  const hostPreconnect = evidence.egress.host.connections > 0;
  check("control: the host's WebRTC and preconnect reach their sinks", hostStun && hostPreconnect, evidence.egress.host);
  for (const label of ["proxy", "view"]) {
    const entry = evidence.egress[label];
    gap(`WebRTC (STUN) from the ${label} reaches the network`, entry.stunPackets > 0, hostStun, entry);
    gap(`preconnect from the ${label} reaches the network`, entry.connections > 0, hostPreconnect, entry);
  }
  // Recorded, not checked: whether CSP `webrtc 'block'` stops this engine's STUN.
  const asked = evidence.egress["view asking for webrtc 'block'"];
  evidence.webrtcBlockDirective =
    typeof asked === "string"
      ? asked
      : asked.stunPackets > 0
        ? "not honoured: STUN still sent"
        : hostStun
          ? "honoured: no STUN"
          : "inconclusive: the host control sent no STUN";
}

let failure;
try {
  await main();
} catch (error) {
  failure = error;
} finally {
  await browser?.close().catch(() => undefined);
  if (app?.pid && app.exitCode === null) {
    try {
      execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // Already gone.
    }
  }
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

const LABELS = { pass: "PASS  ", fail: "FAIL  ", gap: "GAP   ", closed: "CLOSED" };
for (const { name, status } of checks) console.log(`${LABELS[status]}  ${name}`);
if (process.env.GITHUB_ACTIONS) {
  for (const { name, status } of checks) {
    if (status === "gap") console.log(`::warning title=Known gap::${name}`);
    if (status === "closed") console.log(`::warning title=Gap closed, update run.mjs and ${EGRESS_ISSUE}::${name}`);
  }
}
if (evidence.webrtcBlockDirective) console.log(`\nCSP webrtc 'block' on this engine: ${evidence.webrtcBlockDirective}`);
if (failure) {
  console.error(`\nThe run stopped: ${evidence.error}`);
  process.exit(2);
}
const failed = checks.filter((c) => c.status === "fail").length;
const gaps = checks.filter((c) => c.status === "gap").length;
const closed = checks.filter((c) => c.status === "closed").length;
console.log(
  `\n${checks.length - failed - gaps - closed} passed, ${gaps} known gaps and ${closed} closed (${EGRESS_ISSUE}), ${failed} failed. Evidence: ${join(options.out, "evidence.json")}`,
);
process.exit(failed ? 1 : 0);
