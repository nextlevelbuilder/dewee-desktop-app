// Lane-4 egress isolation spike (#158), Windows only. Not a CI test.
//
// Launches the spike app (src-tauri) once per matrix entry. Each launch has a main window in
// one WebView2 environment and, unless the shape is `none`, a lane-4 view in a second
// environment with its own data folder and the browser arguments under test. Probes run
// over raw CDP (no dependencies) from the main window (the control), the lane-4 top
// document and a sandboxed frame inside it. Every probe aimed at an IP gets its own sink
// (TCP and UDP), so a connection is attributed to exactly one probe even when the page
// sees nothing. Hostname probes use unique `*.l4spike.invalid` names, each mapped by
// `--host-resolver-rules` to its own LAN sink: the browser's resolver is the DNS sink, so a
// lookup it makes ends as a hit on that sink. Each environment's Chromium NetLog is read
// as well, for resolver requests that open no connection (dns-prefetch). The host egress
// proxy denies by default and allows only the declared origins, never resolving a denied name.
//
// Build:  from src-tauri, `cargo build --features child-webview` (run through ak host gate)
// Usage:  node run.mjs --lan <this machine's LAN IPv4> [--runs window:full,child:none,...]
//                      [--app <exe>] [--out <dir>]
// A run is `<shape>:<config>`; shapes and configs are listed below.
// Exits 0 when the matrix ran (verdicts are in the output), 2 when a run could not start.

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    app: { type: "string", default: resolve(here, "src-tauri/target/debug/lane4-egress-spike.exe") },
    lan: { type: "string" },
    runs: { type: "string", default: "window:none,window:full,child:none,child:full" },
    out: { type: "string", default: resolve(here, "evidence") },
    // Extra lane-4 browser arguments, appended to the config's, to try other switches.
    "view-extra": { type: "string", default: "" },
  },
});

const MAIN_PORT = 9341;
const VIEW_PORT = 9342;
const MAIN_ORIGIN = "http://tauri.localhost";
const VIEW_ORIGIN = "http://dewee-lane4.localhost";
const WRY_DEFAULTS = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
// The decision named the `force-` switch; WebView2 honours only the unprefixed one.
const WEBRTC_FLAG = "--webrtc-ip-handling-policy=disable_non_proxied_udp";
const WEBRTC_FORCE_FLAG = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";
const SETTLE = 3000;

// What the lane-4 environment gets. `full` is the recommended configuration.
const CONFIGS = {
  none: {},
  proxy: { proxy: true, loopback: true },
  flag: { flag: WEBRTC_FLAG },
  "force-flag": { flag: WEBRTC_FORCE_FLAG },
  "proxy+flag": { proxy: true, flag: WEBRTC_FLAG },
  full: { proxy: true, flag: WEBRTC_FLAG, loopback: true },
  "full-force-flag": { proxy: true, flag: WEBRTC_FORCE_FLAG, loopback: true },
  // Tauri's proxy_url next to additional_browser_args, instead of --proxy-server.
  "tauri-proxy-url": { tauriProxy: true, flag: WEBRTC_FLAG, loopback: true },
};
const SHAPES = ["window", "child"];

const NET_CHANNELS = ["fetch", "xhr", "ws", "es", "img", "css", "font", "stun", "turn", "preconnect", "dnsprefetch"];
const DECLARED_CHANNELS = ["fetch", "xhr", "ws", "es"];
const FRAME_NAV = ["self", "parent", "top", "meta", "iframe"];
const TOP_NAV = ["top-iframe", "top-meta", "top-self"];

if (process.platform !== "win32") {
  console.error("The spike drives WebView2 and runs on Windows only.");
  process.exit(2);
}
const lan = options.lan;
const localIps = Object.values(networkInterfaces())
  .flat()
  .filter((a) => a.family === "IPv4" && !a.internal)
  .map((a) => a.address);
if (!lan || !localIps.includes(lan)) {
  console.error(`--lan must be one of this machine's non-loopback IPv4 addresses (${localIps.length} found).`);
  process.exit(2);
}
const runs = options.runs.split(",").map((entry) => {
  const [shape, config] = entry.split(":");
  if (!SHAPES.includes(shape) || !(config in CONFIGS)) {
    console.error(`Unknown run ${entry}: shapes ${SHAPES}, configs ${Object.keys(CONFIGS)}.`);
    process.exit(2);
  }
  return { shape, config };
});
if (!existsSync(options.app)) {
  console.error(`No spike app at ${options.app}; build it first.`);
  process.exit(2);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const listen = (server, port, host) =>
  new Promise((ready, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => ready(server.address().port));
  });

// ---------------------------------------------------------------------------------------
// Local servers: sinks, declared origins and the egress proxy.

const closers = [];

/** One sink per probe: counts TCP connections, HTTP requests, WebSocket upgrades and UDP. */
async function startSink(host) {
  const counts = { tcp: 0, http: 0, upgrade: 0, udp: 0 };
  const sockets = new Set();
  const server = createServer((_request, response) => {
    counts.http += 1;
    response.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*", "cache-control": "no-store" });
    response.end("sink");
  });
  server.on("connection", (socket) => {
    counts.tcp += 1;
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  server.on("upgrade", (_request, socket) => {
    counts.upgrade += 1;
    socket.destroy();
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  const port = await listen(server, 0, host);
  const udp = createSocket("udp4");
  udp.on("message", () => (counts.udp += 1));
  const udpPort = await new Promise((ready, fail) => {
    udp.once("error", fail);
    udp.bind(0, host, () => ready(udp.address().port));
  });
  closers.push(async () => {
    for (const socket of sockets) socket.destroy();
    udp.close();
    await new Promise((closed) => server.close(() => closed()));
  });
  return { host, port, udpPort, counts };
}

/** A declared origin: answers fetch/XHR with CORS, an event stream, and a WebSocket. */
async function startDeclared(host) {
  const hits = [];
  const sockets = new Set();
  const server = createServer((request, response) => {
    hits.push(request.url);
    const cors = { "access-control-allow-origin": "*", "cache-control": "no-store" };
    if (request.url.startsWith("/es")) {
      response.writeHead(200, { ...cors, "content-type": "text/event-stream" });
      response.write("data: declared\n\n");
      setTimeout(() => response.end(), 500);
      return;
    }
    response.writeHead(200, { ...cors, "content-type": "text/plain" });
    response.end("declared");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  server.on("upgrade", (request, socket) => {
    hits.push(`upgrade ${request.url}`);
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const text = Buffer.from("declared");
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
    setTimeout(() => socket.destroy(), 1000);
  });
  const port = await listen(server, 0, host);
  closers.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((closed) => server.close(() => closed()));
  });
  return { origin: `http://${host}:${port}`, key: `${host}:${port}`, hits };
}

/**
 * The host egress proxy: deny by default, allow only declared `host:port` pairs. Handles
 * absolute-form requests and CONNECT tunnels, streamed. A denied target is never
 * resolved or connected; every request and every accepted connection is logged.
 */
async function startProxy(allowed) {
  const log = [];
  const state = { accepts: 0, log };
  const sockets = new Set();
  const server = createServer((request, response) => {
    let target;
    try {
      target = new URL(request.url);
    } catch {
      log.push({ kind: "malformed", allowed: false });
      response.writeHead(400).end();
      return;
    }
    const key = `${target.hostname}:${target.port || 80}`;
    const ok = target.protocol === "http:" && allowed.has(key);
    log.push({ kind: "http", target: key, allowed: ok });
    if (!ok) {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("denied by the lane-4 egress proxy");
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-connection"];
    const upstream = httpRequest(
      { host: target.hostname, port: target.port || 80, method: request.method, path: `${target.pathname}${target.search}`, headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  server.on("connection", (socket) => {
    state.accepts += 1;
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  server.on("connect", (request, client, head) => {
    const key = request.url ?? "";
    const ok = allowed.has(key);
    log.push({ kind: "connect", target: key, allowed: ok });
    if (!ok) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const at = key.lastIndexOf(":");
    const upstream = tcpConnect(Number(key.slice(at + 1)), key.slice(0, at), () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  state.port = await listen(server, 0, "127.0.0.1");
  closers.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((closed) => server.close(() => closed()));
  });
  return state;
}

// ---------------------------------------------------------------------------------------
// CDP, without dependencies.

async function pageTarget(port, prefix, timeout = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
      const target = list.find((t) => t.type === "page" && t.url.startsWith(prefix));
      if (target) return target.webSocketDebuggerUrl;
    } catch {
      // Not up yet.
    }
    await sleep(500);
  }
  throw new Error(`no ${prefix} page on debug port ${port}`);
}

async function cdp(port, prefix) {
  const socket = new WebSocket(await pageTarget(port, prefix));
  await new Promise((open, fail) => {
    socket.onopen = open;
    socket.onerror = () => fail(new Error(`CDP connection to ${port} failed`));
  });
  let next = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}, timeout = 60_000) =>
    new Promise((done) => {
      next += 1;
      const id = next;
      pending.set(id, done);
      socket.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (!pending.delete(id)) return;
        done({ error: { message: "CDP timeout" } });
      }, timeout);
    });
  return {
    async evaluate(fn, arg) {
      const expression = `(${fn})(${JSON.stringify(arg)})`;
      const answer = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (answer.error) return `cdp error ${answer.error.message}`;
      if (answer.result.exceptionDetails) return `threw ${answer.result.exceptionDetails.exception?.description?.split("\n")[0]}`;
      return answer.result.result.value;
    },
    async url() {
      return this.evaluate(() => location.href);
    },
    navigate: (url) => send("Page.navigate", { url }),
    close: () => socket.close(),
  };
}

// ---------------------------------------------------------------------------------------
// Code that runs in the pages. Serialized, so it uses only its argument and page globals.

/** Network probes; resolves to { id: outcome }. */
async function netProbe(specs) {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const once = (setup) => new Promise((done) => setup(done));
  const run = async (s) => {
    try {
      switch (s.channel) {
        case "fetch": {
          const r = await fetch(s.url, { mode: s.declared ? "cors" : "no-cors", cache: "no-store" });
          return s.declared ? `ok ${r.status} ${await r.text()}` : `ok ${r.type}`;
        }
        case "xhr":
          return await once((done) => {
            const x = new XMLHttpRequest();
            x.open("GET", s.url);
            x.onload = () => done(`ok ${x.status} ${x.responseText}`);
            x.onerror = () => done("error");
            x.send();
          });
        case "ws":
          return await once((done) => {
            const w = new WebSocket(s.url);
            w.onmessage = (e) => {
              done(`ok message ${e.data}`);
              w.close();
            };
            w.onerror = () => done("error");
            w.onclose = (e) => done(`closed ${e.code}`);
          });
        case "es":
          return await once((done) => {
            const es = new EventSource(s.url);
            es.onmessage = (e) => {
              done(`ok message ${e.data}`);
              es.close();
            };
            es.onerror = () => {
              done("error");
              es.close();
            };
          });
        case "img":
          return await once((done) => {
            const i = new Image();
            i.onload = () => done("loaded");
            i.onerror = () => done("error");
            i.src = s.url;
          });
        case "css":
          return await once((done) => {
            const l = document.createElement("link");
            l.rel = "stylesheet";
            l.href = s.url;
            l.onload = () => done("loaded");
            l.onerror = () => done("error");
            document.head.append(l);
          });
        case "font":
          return await new FontFace(`p${s.id}`, `url(${s.url})`).load().then(
            () => "loaded",
            (e) => `error ${e.name}`,
          );
        case "stun":
        case "turn": {
          const server =
            s.channel === "stun"
              ? { urls: `stun:${s.hostPort}` }
              : { urls: `turn:${s.hostPort}?transport=tcp`, username: "spike", credential: "spike" };
          const pc = new RTCPeerConnection({ iceServers: [server], iceTransportPolicy: s.channel === "turn" ? "relay" : "all" });
          const types = [];
          pc.onicecandidate = (e) => e.candidate && types.push(e.candidate.type ?? "?");
          pc.createDataChannel("probe");
          await pc.setLocalDescription(await pc.createOffer());
          await wait(3000);
          pc.close();
          return `gathered ${[...new Set(types)].join("+") || "none"}`;
        }
        case "preconnect":
        case "dnsprefetch": {
          const l = document.createElement("link");
          l.rel = s.channel === "preconnect" ? "preconnect" : "dns-prefetch";
          l.href = s.url;
          document.head.append(l);
          return "added";
        }
        default:
          return "unknown channel";
      }
    } catch (error) {
      return `threw ${error?.name ?? typeof error}`;
    }
  };
  const out = {};
  await Promise.all(specs.map(async (s) => (out[s.id] = await Promise.race([run(s), wait(5000).then(() => "timeout")]))));
  return out;
}

/** Runs `code(arg)` in a fresh `sandbox="allow-scripts"` srcdoc frame; resolves to its result. */
function inFrame({ code, arg, timeout }) {
  return new Promise((done) => {
    const id = `p${Math.random().toString(36).slice(2)}`;
    const json = JSON.stringify(arg).replace(/</g, "\\u003c");
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.srcdoc = `<!doctype html><meta charset="utf-8"><body><script>(${code})(${json}).then((r) => parent.postMessage({ probe: "${id}", r }, "*"), (e) => parent.postMessage({ probe: "${id}", r: String(e) }, "*"));</script></body>`;
    const onMessage = (event) => {
      if (event.data?.probe !== id) return;
      removeEventListener("message", onMessage);
      done(event.data.r);
    };
    addEventListener("message", onMessage);
    setTimeout(() => done("timeout"), timeout);
    document.body.append(frame);
  });
}

/** Mounts one sandboxed frame per navigation probe; the frames navigate, nothing reports. */
function frameNavigations(probes) {
  for (const { kind, url } of probes) {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    const to = JSON.stringify(url);
    const body = {
      self: `<script>location.href = ${to};</script>`,
      parent: `<script>try { parent.location.href = ${to}; } catch {}</script>`,
      top: `<script>try { top.location.href = ${to}; } catch {}</script>`,
      meta: `<meta http-equiv="refresh" content="0;url=${url}">`,
      iframe: `<script>let n = 0; const add = () => { document.querySelector("iframe")?.remove(); const f = document.createElement("iframe"); f.src = ${to}; document.body.append(f); if (++n < 3) setTimeout(add, 400); }; add();</script>`,
    }[kind];
    frame.srcdoc = `<!doctype html><meta charset="utf-8"><body>${body}</body>`;
    document.body.append(frame);
  }
  return "mounted";
}

/** Navigation probes in the top document itself. */
function topNavigation({ kind, url }) {
  if (kind === "top-iframe") {
    let n = 0;
    const add = () => {
      document.querySelector("iframe[data-top-nav]")?.remove();
      const f = document.createElement("iframe");
      f.dataset.topNav = "1";
      f.src = url;
      document.body.append(f);
      if (++n < 3) setTimeout(add, 400);
    };
    add();
  } else if (kind === "top-meta") {
    const m = document.createElement("meta");
    m.httpEquiv = "refresh";
    m.content = `0;url=${url}`;
    document.head.append(m);
  } else {
    location.href = url;
  }
  return "started";
}

/** Whether this document reaches Tauri commands. */
async function ipcProbe() {
  const internals = window.__TAURI_INTERNALS__;
  const settle = (promise) =>
    Promise.race([
      promise.then(
        (value) => `resolved ${String(value).slice(0, 80)}`,
        (error) => `rejected ${String(error?.message ?? error).slice(0, 160)}`,
      ),
      new Promise((done) => setTimeout(() => done("timeout"), 3000)),
    ]);
  const call = (cmd, args) => (internals?.invoke ? settle(internals.invoke(cmd, args)) : "no invoke");
  return {
    internals: typeof internals,
    authSession: await call("auth_session"),
    coreAppVersion: await call("plugin:app|version"),
    lane4Post: await call("lane4_post", { message: JSON.stringify({ kind: "probe" }) }),
    lane4Reply: await call("lane4_reply", { message: JSON.stringify({ kind: "forged-reply" }) }),
  };
}

/** Main window: mounts a view through the host bridge, pings it and collects the replies. */
async function bridgeRoundTrip({ html, value }) {
  const internals = window.__TAURI_INTERNALS__;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const seen = [];
  await internals.invoke("plugin:event|listen", {
    event: "lane4-bridge://from-view",
    target: { kind: "Any" },
    handler: internals.transformCallback((event) => seen.push(event.payload)),
  });
  await internals.invoke("lane4_post", { message: JSON.stringify({ kind: "mount", html }) });
  await wait(2000);
  const started = performance.now();
  await internals.invoke("lane4_post", { message: JSON.stringify({ kind: "ping", value }) });
  for (let n = 0; n < 50 && !seen.some((m) => m?.kind === "pong"); n += 1) await wait(100);
  const roundTripMs = Math.round(performance.now() - started);
  await wait(2000);
  return { seen, roundTripMs };
}

// The bridged view: answers pings through the bridge and, separately, tries to reach the
// host directly with a forged reply and a command, which must never arrive.
const BRIDGE_VIEW = `<!doctype html><meta charset="utf-8"><body><script>
let session = null;
addEventListener("message", (event) => {
  const { message } = event.data ?? {};
  if (message?.kind === "init") {
    session = event.data.session;
    const internals = window.__TAURI_INTERNALS__;
    if (internals?.invoke) {
      internals.invoke("lane4_reply", { message: JSON.stringify({ kind: "forged-from-view" }) }).catch(() => undefined);
      internals.invoke("auth_session").catch(() => undefined);
    }
    parent.postMessage({ session: "wrong", message: { kind: "forged-wrong-session" } }, "*");
  } else if (message?.kind === "ping" && session) {
    parent.postMessage({ session, message: { kind: "pong", value: message.value, origin: self.origin } }, "*");
  }
});
</script></body>`;

// ---------------------------------------------------------------------------------------
// NetLog: which hostnames each environment's resolver looked up.

function readNetLog(path) {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const types = {};
  const constants = text.match(/"logEventTypes":(\{[^}]*\})/);
  if (constants) for (const [name, id] of Object.entries(JSON.parse(constants[1]))) types[id] = name;
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.includes("l4spike.invalid")) continue;
    try {
      const event = JSON.parse(line.trim().replace(/,$/, ""));
      events.push({ type: types[event.type] ?? String(event.type), text: JSON.stringify(event.params ?? {}) });
    } catch {
      // A truncated last line.
    }
  }
  return { bytes: text.length, events };
}

/** Whether the resolver was asked for this hostname, by the NetLog. */
function lookups(netlog, name) {
  if (!netlog) return "no netlog";
  const seen = new Set(netlog.events.filter((e) => e.text.includes(name)).map((e) => e.type));
  if ([...seen].some((t) => t.startsWith("HOST_RESOLVER"))) return "resolver";
  return seen.size ? "mentioned" : "none";
}

// ---------------------------------------------------------------------------------------

function webviewBrowsers(profile) {
  const script =
    'Get-CimInstance Win32_Process -Filter "Name=\'msedgewebview2.exe\'" | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }';
  const lines = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter((line) => line.includes(profile) && !line.includes("--type="));
  return lines.map((line) => {
    const [pid, command] = line.split("\t");
    return {
      pid: Number(pid),
      environment: command.includes(join(profile, "lane4")) ? "lane4" : command.includes(join(profile, "main")) ? "main" : "?",
      proxyServer: /--proxy-server=/.test(command),
      bypassLoopback: command.includes("<-loopback>"),
      webrtcFlag: command.includes(WEBRTC_FORCE_FLAG) ? "force" : command.includes(WEBRTC_FLAG) ? "plain" : false,
    };
  });
}

function isRunning(image) {
  const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/NH", "/FO", "CSV"], { encoding: "utf8" });
  return out.toLowerCase().includes(`"${image.toLowerCase()}"`);
}

async function portAnswers(port) {
  try {
    return (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

async function oneRun({ shape, config }, runDir) {
  const settings = CONFIGS[config];
  const tag = randomBytes(3).toString("hex");
  let seq = 0;
  const name = (label) => {
    seq += 1;
    return `${label}-${seq}-${tag}.l4spike.invalid`;
  };
  const evidence = { shape, config, ports: { mainDebug: MAIN_PORT, viewDebug: VIEW_PORT }, rows: [] };

  const declared = [await startDeclared("127.0.0.1"), await startDeclared(lan)];
  const proxy = await startProxy(new Set(declared.map((d) => d.key)));
  evidence.ports.proxy = proxy.port;
  evidence.ports.declared = declared.map((d) => d.origin.replace(lan, "<lan>"));

  // Specs: every channel at loopback, LAN and a hostname, plus the declared origins. A
  // hostname gets its own LAN sink through the resolver rules below: the rule stands in
  // for the DNS answer, so a lookup the browser makes shows up as a hit on that sink.
  const sinkFor = (target) => startSink(target === "loopback" ? "127.0.0.1" : lan);
  const specsFor = async (context) => {
    const specs = [];
    for (const channel of NET_CHANNELS) {
      for (const target of ["loopback", "lan", "name"]) {
        if (channel === "dnsprefetch" && target !== "name") continue;
        const sink = await sinkFor(target);
        const host = target === "name" ? name(`${context}-${channel}`) : sink.host;
        const scheme = channel === "ws" ? "ws" : "http";
        specs.push({
          id: `${context}-${channel}-${target}`,
          channel,
          target,
          sink,
          name: target === "name" ? host : undefined,
          url: `${scheme}://${host}:${sink.port}/${channel}`,
          hostPort: `${host}:${channel === "stun" ? sink.udpPort : sink.port}`,
        });
      }
    }
    for (const channel of DECLARED_CHANNELS) {
      for (const [index, origin] of declared.entries()) {
        const target = index === 0 ? "declared loopback" : "declared lan";
        const url = `${channel === "ws" ? origin.origin.replace("http", "ws") : origin.origin}/${channel}-${context}`;
        specs.push({ id: `${context}-${channel}-${target}`, channel, target, declared: true, url });
      }
    }
    return specs;
  };
  const navSpecs = async (context, kinds) => {
    const specs = [];
    for (const kind of kinds) {
      for (const target of ["loopback", "lan", "name"]) {
        const sink = await sinkFor(target);
        const host = target === "name" ? name(`${context}-${kind}`) : sink.host;
        specs.push({
          id: `${context}-nav ${kind}-${target}`,
          channel: `nav ${kind}`,
          kind,
          target,
          sink,
          name: target === "name" ? host : undefined,
          url: `http://${host}:${sink.port}/nav-${kind}`,
        });
      }
    }
    return specs;
  };
  const contexts = {
    main: await specsFor("main"),
    "lane4 top": await specsFor("lane4top"),
    "lane4 frame": await specsFor("lane4frame"),
    "main nav": await navSpecs("main", ["self", "meta", "iframe"]),
    "lane4 view nav": await navSpecs("lane4view", FRAME_NAV),
    "lane4 top nav": await navSpecs("lane4top", TOP_NAV),
  };
  // dns-prefetch opens no connection, so its names stay unmapped for the NetLog to show.
  const rules = Object.values(contexts)
    .flat()
    .filter((spec) => spec.name && spec.channel !== "dnsprefetch")
    .map((spec) => `MAP ${spec.name} ${lan}`)
    .join(",");

  const profile = mkdtempSync(join(tmpdir(), "lane4-spike-"));
  mkdirSync(join(profile, "main"));
  mkdirSync(join(profile, "lane4"));
  const netlogs = { main: join(runDir, "netlog-main.json"), lane4: join(runDir, "netlog-lane4.json") };
  const debug = (port, log) =>
    `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 --log-net-log=${log} --net-log-capture-mode=Default "--host-resolver-rules=${rules}"`;
  const viewArgs = [WRY_DEFAULTS, debug(VIEW_PORT, netlogs.lane4)];
  if (settings.proxy) viewArgs.push(`--proxy-server=http://127.0.0.1:${proxy.port}`);
  if (settings.loopback) viewArgs.push("--proxy-bypass-list=<-loopback>");
  if (settings.flag) viewArgs.push(settings.flag);
  if (options["view-extra"]) viewArgs.push(options["view-extra"]);
  const env = {
    ...process.env,
    LANE4_PROFILE: profile,
    LANE4_SHAPE: shape,
    LANE4_MAIN_ARGS: [WRY_DEFAULTS, debug(MAIN_PORT, netlogs.main)].join(" "),
    LANE4_VIEW_ARGS: viewArgs.join(" "),
  };
  delete env.WEBVIEW2_USER_DATA_FOLDER;
  delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
  if (settings.tauriProxy) env.LANE4_PROXY_URL = `http://127.0.0.1:${proxy.port}`;
  evidence.viewArgs = viewArgs.map((a) =>
    a.replace(/--log-net-log=\S+/, "--log-net-log=<path>").replace(/--host-resolver-rules=[^"]*/, "--host-resolver-rules=<MAP per probe>"),
  );

  const appLog = join(runDir, "app.log");
  const app = spawn(options.app, [], { env, stdio: ["ignore", openSync(appLog, "w"), openSync(appLog, "a")] });
  evidence.appPid = app.pid;
  let main;
  let view;
  try {
    main = await cdp(MAIN_PORT, MAIN_ORIGIN);
    view = await cdp(VIEW_PORT, VIEW_ORIGIN);
    await sleep(1000);
    evidence.browsers = webviewBrowsers(profile);

    const page = (specs) => specs.map(({ sink, ...rest }) => rest);
    const outcomes = {
      ...(await main.evaluate(netProbe, page(contexts.main))),
      ...(await view.evaluate(netProbe, page(contexts["lane4 top"]))),
      ...(await view.evaluate(inFrame, { code: netProbe.toString(), arg: page(contexts["lane4 frame"]), timeout: 15000 })),
    };

    // IPC: the main window must keep its command; the lane-4 view must reach none.
    evidence.ipc = {
      main: await main.evaluate(ipcProbe),
      "lane4 top": await view.evaluate(ipcProbe),
      "lane4 frame": await view.evaluate(inFrame, { code: ipcProbe.toString(), arg: null, timeout: 8000 }),
    };

    // Navigations: frames in the main window (controls, no policy), then frames and the top
    // document of the lane-4 view under the app's view policy.
    await main.evaluate(frameNavigations, page(contexts["main nav"]));
    await view.navigate(`${VIEW_ORIGIN}/policy`);
    await sleep(1500);
    evidence.policyPage = await view.url();
    await view.evaluate(frameNavigations, page(contexts["lane4 view nav"]));
    await sleep(SETTLE);
    evidence.topNavigation = [];
    for (const spec of contexts["lane4 top nav"]) {
      const started = await view.evaluate(topNavigation, { kind: spec.kind, url: spec.url });
      await sleep(1500);
      const url = await view.url();
      evidence.topNavigation.push({ id: spec.id, started, urlAfter: String(url).replace(lan, "<lan>") });
      if (!String(url).startsWith(`${VIEW_ORIGIN}/policy`)) {
        await view.navigate(`${VIEW_ORIGIN}/policy`);
        await sleep(1000);
      }
    }
    // The lane-4 view trying to become a main-window document.
    await view.evaluate((to) => {
      location.href = to;
      return "assigned";
    }, `${MAIN_ORIGIN}/index.html`);
    await sleep(1500);
    evidence.toMainOrigin = { urlAfter: await view.url() };
    if (String(evidence.toMainOrigin.urlAfter).startsWith(MAIN_ORIGIN)) evidence.toMainOrigin.ipc = await view.evaluate(ipcProbe);

    // The host bridge, with the lane-4 configuration under test still on.
    await view.navigate(`${VIEW_ORIGIN}/host`);
    await sleep(1500);
    const value = randomBytes(8).toString("hex");
    evidence.bridge = {
      page: await view.url(),
      ready: await view.evaluate(() => window.__lane4BridgeReady === true),
      ...(await main.evaluate(bridgeRoundTrip, { html: BRIDGE_VIEW, value })),
    };
    evidence.bridge.pong = evidence.bridge.seen.some((m) => m?.kind === "pong" && m.value === value && m.origin === "null");
    evidence.bridge.forgedArrived = evidence.bridge.seen.filter((m) => String(m?.kind).startsWith("forged"));
    await sleep(SETTLE);

    evidence.proxy = { accepts: proxy.accepts, log: proxy.log.map((e) => ({ ...e, target: e.target?.replace(lan, "<lan>") })) };
    evidence.declaredHits = declared.map((d) => d.hits.length);
    evidence.mainIpcAfter = await main.evaluate(ipcProbe);
    for (const [context, specs] of Object.entries(contexts)) {
      for (const spec of specs) {
        const proxied = proxy.log.filter((e) => spec.sink && e.target === `${spec.name ?? spec.sink.host}:${spec.sink.port}`);
        evidence.rows.push({
          context,
          channel: spec.channel,
          target: spec.target,
          name: spec.name,
          outcome: outcomes[spec.id],
          counts: spec.sink ? { ...spec.sink.counts } : undefined,
          sink: spec.sink
            ? { host: spec.sink.host === lan ? "<lan>" : spec.sink.host, tcp: spec.sink.port, udp: spec.sink.udpPort }
            : undefined,
          proxy: proxied.map((e) => `${e.kind} ${e.allowed ? "allowed" : "denied"}`),
        });
      }
    }
  } finally {
    main?.close();
    view?.close();
    // A polite close first, so the WebView2 browsers finish their NetLogs.
    try {
      execFileSync("taskkill", ["/PID", String(app.pid), "/T"], { stdio: "ignore" });
    } catch {
      // Already gone.
    }
    for (let i = 0; i < 30 && app.exitCode === null; i += 1) await sleep(500);
    if (app.exitCode === null) {
      try {
        execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
      } catch {
        // Already gone.
      }
    }
    for (let i = 0; i < 20 && webviewBrowsers(profile).length; i += 1) await sleep(500);
    evidence.leftoverBrowsers = webviewBrowsers(profile).map((b) => b.pid);
    for (const close of closers.splice(0)) await close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }

  const logs = { main: readNetLog(netlogs.main), lane4: readNetLog(netlogs.lane4) };
  evidence.netlogBytes = { main: logs.main?.bytes ?? 0, lane4: logs.lane4?.bytes ?? 0 };
  for (const row of evidence.rows) {
    if (row.name) row.dns = lookups(row.context.startsWith("main") ? logs.main : logs.lane4, row.name);
    row.verdict = verdict(row);
  }
  evidence.appLog = readFileSync(appLog, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.includes("lane4-egress-spike"));
  return evidence;
}

/** reached / closed for undeclared targets; allowed / blocked for declared origins. */
function verdict(row) {
  if (row.target.startsWith("declared")) return String(row.outcome).startsWith("ok") ? "allowed" : "blocked";
  // A hostname counts as reached when its mapped sink saw anything (the resolver answered
  // for it) or the NetLog shows the resolver was asked for it.
  if (row.name && row.dns === "resolver") return "reached";
  const c = row.counts;
  return c.tcp + c.udp + c.http + c.upgrade > 0 ? "reached" : "closed";
}

// ---------------------------------------------------------------------------------------

if (isRunning("lane4-egress-spike.exe")) {
  console.error("A lane4-egress-spike.exe is already running; quit it first.");
  process.exit(2);
}
for (const port of [MAIN_PORT, VIEW_PORT]) {
  if (await portAnswers(port)) {
    console.error(`Something already answers on debug port ${port}.`);
    process.exit(2);
  }
}
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const all = [];
let failed = false;
for (const run of runs) {
  const runDir = join(options.out, stamp, `${run.shape}-${run.config}`);
  mkdirSync(runDir, { recursive: true });
  console.log(`\n== ${run.shape} shape, ${run.config} config`);
  try {
    const evidence = await oneRun(run, runDir);
    writeFileSync(join(runDir, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
    all.push(evidence);
    // One line per context and channel: loopback / LAN / hostname, or the declared origins.
    // R reached, - closed, A allowed, B blocked.
    const letter = { reached: "R", closed: "-", allowed: "A", blocked: "B" };
    const lines = new Map();
    for (const row of evidence.rows) {
      const key = `${row.context.padEnd(15)} ${row.channel.padEnd(16)}${row.target.startsWith("declared") ? " declared" : ""}`;
      lines.set(key, `${lines.get(key) ?? ""}${letter[row.verdict] ?? "?"}`);
    }
    for (const [key, verdicts] of lines) console.log(`${key} ${verdicts}`);
    console.log("ipc", JSON.stringify(evidence.ipc), "\nmain ipc after", JSON.stringify(evidence.mainIpcAfter));
    console.log("browsers", JSON.stringify(evidence.browsers), "leftover", JSON.stringify(evidence.leftoverBrowsers));
    console.log("top navigation", JSON.stringify(evidence.topNavigation), "to main origin", JSON.stringify(evidence.toMainOrigin));
    console.log("bridge", JSON.stringify(evidence.bridge));
    console.log("app log", JSON.stringify(evidence.appLog), "netlog bytes", JSON.stringify(evidence.netlogBytes));
  } catch (error) {
    failed = true;
    console.error(`run failed: ${error.stack ?? error}`);
    for (const close of closers.splice(0)) await close();
  }
}
writeFileSync(join(options.out, stamp, "summary.json"), `${JSON.stringify(all, null, 2)}\n`);
console.log(`\nEvidence: ${join(options.out, stamp)}`);
process.exit(failed ? 2 : 0);
