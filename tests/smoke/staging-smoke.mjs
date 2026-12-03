// Dewee Chat web staging smoke. Staging only: production origins are refused.
//
// Required environment, read by the launcher and never committed:
//   STAGING_WEB_ORIGIN       https origin of the staging web app
//   STAGING_IDP_ORIGIN       https origin of the staging sign-in
//   SMOKE_ALLOWED_ORIGINS    comma-separated https origins this run may use (must include both above)
//   SMOKE_EMAIL_REF          vault ref that holds the smoke account's email
//   SMOKE_PASSWORD_REF       vault ref that holds the smoke account's password
//   SMOKE_WORKSPACE          name of the staging workspace to drive
//   SMOKE_IDP_PASSWORD_PATH  path of the sign-in's password route on the staging sign-in origin
// Optional: SMOKE_EVIDENCE_DIR, where step lines are saved (default .smoke-evidence/<stamp>).
//
// Usage: node tests/smoke/staging-smoke.mjs
//
// Launcher form only. The launcher refuses to start when SMOKE_EMAIL or SMOKE_PASSWORD is already
// in the environment. It then runs `ak secrets run`, which releases the two refs to the child as
// SMOKE_EMAIL and SMOKE_PASSWORD. ak rebuilds the child environment, so every other setting travels
// to the child as an argument. The child is started with --ak-launch. That marker is a convention
// between the launcher and the child, not enforcement: a direct run with exported credentials can
// pass it. The control that matters is ak's grant, which releases a value only to the granted
// program.
//
// Exec grant (operator): `ak secrets run` needs an exec grant for the Node binary. Scope it to one
// smoke run and the staging smoke account. Afterwards revoke both refs with the exec form, which
// names the grant the way it was made (--exec and --env; --agent is required):
//   ak secrets revoke <SMOKE_EMAIL_REF> --agent claude --exec <node path> --env SMOKE_EMAIL
//   ak secrets revoke <SMOKE_PASSWORD_REF> --agent claude --exec <node path> --env SMOKE_PASSWORD
// An ordinary revoke leaves exec grants in place, so do not rely on it.
//
// Pass rule: the run passes only when every required step records true, plus each gated step that
// is on. Any thrown error fails the run and exits non-zero.
//
// Gates: chat.run_status (features.chat.children.run_status) is served by the run-status change
// (PR #226). chat.attachments (features.chat.children.attachments) is served by the attachments
// change (PR #232). Gated steps report "skipped" while their capability is off.
//
// Output is statuses, body shapes, event names and key sets only. Cookies, tokens, passwords,
// message text, file names and attachment references are never written. Staging hosts are written
// to the evidence directory, which is git-ignored.
//
// Staging residue (accepted): each run that reaches step 5e leaves one unused 9 MiB paced upload and
// one small text file in the staging media store, plus smoke.exe when that upload is kept. The media
// API has no delete route, so the smoke does not clean up. Each run records the residue on the
// tracking issue.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const LAUNCH_MARKER = "--ak-launch";
const HISTORY_PAGE = 200;
const HISTORY_PAST_END = "999999999";
const MEDIA_CAP = 10 * 1024 * 1024;
const PRODUCTION_ORIGINS = ["https://dewee.sh", "https://app.dewee.sh", "https://chat.dewee.sh"];
const REQUIRED = [
  "signIn",
  "session",
  "me",
  "workspaces",
  "capabilities",
  "agents",
  "history",
  "chat",
  "stop",
  "stopPayloadEmpty",
  "logout",
];
const STAMP = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Saigon" }).replace(/[: ]/g, "-");

const fail = (code, message) => {
  console.error(message);
  process.exit(code);
};

// Normalises an origin: https only, no path, lowercase host, no trailing dot, no default port.
// The origin (https, normalised) of any https URL, or null. Paths are ignored.
function originOfUrl(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    const host = u.hostname.toLowerCase().replace(/\.+$/, "");
    if (!host) return null;
    return u.port && u.port !== "443" ? `https://${host}:${u.port}` : `https://${host}`;
  } catch {
    return null;
  }
}
// A configured origin: an https origin with no path. Returns null for anything else.
function normalizeOrigin(value) {
  try {
    const u = new URL(value);
    if (u.pathname !== "/" && u.pathname !== "") return null;
  } catch {
    return null;
  }
  return originOfUrl(value);
}
const isProduction = (origin) => PRODUCTION_ORIGINS.includes(origin);
// A refusal message, or null when both origins may be used.
function checkOrigins(web, idp, allowed) {
  if (!web || !idp) return "the web and IdP origins must be https origins";
  if (isProduction(web) || isProduction(idp)) return "refusing a production origin";
  if (!allowed) return "SMOKE_ALLOWED_ORIGINS must list https origins";
  if (!allowed.includes(web) || !allowed.includes(idp)) return "the web and IdP origins must both be listed in SMOKE_ALLOWED_ORIGINS";
  return null;
}
function parseAllowed(list) {
  const items = (list ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(normalizeOrigin);
  return items.length && items.every(Boolean) ? items : null;
}

if (process.argv.includes(LAUNCH_MARKER)) child();
else launcher();

function launcher() {
  if (process.env.SMOKE_EMAIL || process.env.SMOKE_PASSWORD) {
    fail(
      2,
      "staging-smoke: SMOKE_EMAIL or SMOKE_PASSWORD is set in the environment. Unset them; the script gets them only through ak secrets run. Nothing was sent.",
    );
  }
  const web = normalizeOrigin(process.env.STAGING_WEB_ORIGIN ?? "");
  const idp = normalizeOrigin(process.env.STAGING_IDP_ORIGIN ?? "");
  const allowed = parseAllowed(process.env.SMOKE_ALLOWED_ORIGINS);
  const refusal = checkOrigins(web, idp, allowed);
  if (refusal) fail(2, `staging-smoke: ${refusal}. Nothing was sent.`);
  const required = {
    SMOKE_EMAIL_REF: process.env.SMOKE_EMAIL_REF,
    SMOKE_PASSWORD_REF: process.env.SMOKE_PASSWORD_REF,
    SMOKE_WORKSPACE: process.env.SMOKE_WORKSPACE,
    SMOKE_IDP_PASSWORD_PATH: process.env.SMOKE_IDP_PASSWORD_PATH,
  };
  const missing = Object.entries(required)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) fail(2, `staging-smoke: set ${missing.join(", ")}. Nothing was sent.`);
  if (!required.SMOKE_IDP_PASSWORD_PATH.startsWith("/"))
    fail(2, "staging-smoke: SMOKE_IDP_PASSWORD_PATH must start with /. Nothing was sent.");
  const evidence = process.env.SMOKE_EVIDENCE_DIR
    ? resolve(process.env.SMOKE_EVIDENCE_DIR)
    : resolve(dirname(SELF), "..", "..", ".smoke-evidence", STAMP);
  const args = [
    "secrets",
    "run",
    "--env",
    `SMOKE_EMAIL=${required.SMOKE_EMAIL_REF}`,
    "--env",
    `SMOKE_PASSWORD=${required.SMOKE_PASSWORD_REF}`,
    "--",
    process.execPath,
    SELF,
    LAUNCH_MARKER,
    "--web-origin",
    web,
    "--idp-origin",
    idp,
    "--allowed-origins",
    allowed.join(","),
    "--workspace",
    required.SMOKE_WORKSPACE,
    "--idp-password-path",
    required.SMOKE_IDP_PASSWORD_PATH,
    "--out",
    evidence,
  ];
  const child = spawn("ak", args, { stdio: "inherit", shell: false });
  child.on("error", (e) => fail(2, `staging-smoke: could not start ak: ${e.message}`));
  child.on("exit", (code) => process.exit(code ?? 1));
}

function child() {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const EMAIL = process.env.SMOKE_EMAIL;
  const PASSWORD = process.env.SMOKE_PASSWORD;
  if (!EMAIL || !PASSWORD) fail(2, "staging-smoke: credentials were not released by ak secrets run. Nothing was sent.");
  const APP = normalizeOrigin(flag("--web-origin") ?? "");
  const IDP = normalizeOrigin(flag("--idp-origin") ?? "");
  const allowed = parseAllowed(flag("--allowed-origins"));
  const refusal = checkOrigins(APP, IDP, allowed);
  if (refusal) fail(2, `staging-smoke: ${refusal}. Nothing was sent.`);
  const WORKSPACE = flag("--workspace");
  const IDP_PASSWORD_PATH = flag("--idp-password-path");
  const OUT = flag("--out");
  if (!WORKSPACE || !IDP_PASSWORD_PATH || !OUT)
    fail(2, "staging-smoke: missing --workspace, --idp-password-path or --out. Nothing was sent.");
  runSmoke({ APP, IDP, ALLOWED: allowed, EMAIL, PASSWORD, WORKSPACE, IDP_PASSWORD_PATH, OUT }).catch((e) => {
    console.error(`staging-smoke: ${e.message}`);
    process.exit(1);
  });
}

async function runSmoke({ APP, IDP, ALLOWED, EMAIL, PASSWORD, WORKSPACE, IDP_PASSWORD_PATH, OUT }) {
  mkdirSync(OUT, { recursive: true });

  const rec = (o) => {
    const line = JSON.stringify(o);
    console.log(line);
    appendFileSync(join(OUT, "steps.jsonl"), `${line}\n`);
  };
  // Cookies are keyed by normalised origin (scheme, host and port), never by host alone.
  const jar = new Map();
  const originKey = (url) => originOfUrl(url);
  function store(url, res) {
    const key = originKey(url);
    const m = jar.get(key) || new Map();
    for (const c of res.headers.getSetCookie()) {
      const nv = c.split(";")[0];
      const i = nv.indexOf("=");
      const k = nv.slice(0, i).trim(),
        v = nv.slice(i + 1).trim();
      if (!v || /Max-Age=0/i.test(c)) m.delete(k);
      else m.set(k, v);
    }
    jar.set(key, m);
  }
  const cookie = (url) => {
    const m = jar.get(originKey(url));
    return m ? [...m].map(([k, v]) => `${k}=${v}`).join("; ") : "";
  };
  const cookieNames = (origin) => [...(jar.get(normalizeOrigin(origin)) || new Map()).keys()];
  const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  function shape(v, d = 0) {
    if (v === null) return null;
    if (Array.isArray(v)) return v.length ? [`len=${v.length}`, shape(v[0], d + 1)] : ["len=0"];
    if (typeof v === "object") {
      if (d > 4) return "object";
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = shape(x, d + 1);
      return o;
    }
    return typeof v;
  }
  const UA = { "user-agent": "dewee-staging-smoke/1" };
  // Every request goes to an allowlisted https origin, including each redirect hop. redirect is
  // manual, so the script decides whether a hop is followed.
  async function req(url, init = {}) {
    const key = originKey(url);
    if (!key || !ALLOWED.includes(key)) throw new Error("refusing a request outside SMOKE_ALLOWED_ORIGINS");
    const res = await fetch(url, { ...init, redirect: "manual", headers: { ...UA, ...(init.headers || {}), cookie: cookie(url) } });
    store(url, res);
    return res;
  }
  async function body(res) {
    const t = await res.text();
    try {
      return JSON.parse(t);
    } catch {
      return { nonJson: true, ctype: res.headers.get("content-type"), len: t.length };
    }
  }
  const where = (u) => {
    const x = new URL(u);
    return x.host + x.pathname;
  };
  async function follow(url, label, stopAt) {
    let u = url;
    for (let i = 0; i < 12; i++) {
      const res = await req(u);
      const loc = res.headers.get("location");
      const next = loc ? new URL(loc, u) : null;
      rec({
        step: label,
        hop: i,
        at: where(u),
        status: res.status,
        to: next ? where(next.href) : null,
        toQueryKeys: next ? [...next.searchParams.keys()] : null,
        setCookies: res.headers.getSetCookie().map((c) => c.split("=")[0]),
      });
      if (next && res.status >= 300 && res.status < 400) {
        u = next.href;
        if (stopAt?.(next)) return { stoppedAt: next };
        continue;
      }
      return { res, url: u };
    }
    throw new Error("too many redirects");
  }

  // Capability read, as packages/core/src/server-capabilities.ts parses it: a group's state at
  // features.<group>.state and its children at features.<group>.children.<child>.state. A child
  // is on only when its group is on too.
  function capabilityStates(raw) {
    if (!isObj(raw) || !isObj(raw.features)) return null;
    const out = {};
    for (const [name, entry] of Object.entries(raw.features)) {
      if (!isObj(entry) || name.includes(".")) continue;
      out[name] = entry.state;
      if (isObj(entry.children)) for (const [c, v] of Object.entries(entry.children)) if (isObj(v)) out[`${name}.${c}`] = v.state;
    }
    return out;
  }
  const childOn = (states, child) => !!states && states.chat === "on" && states[`chat.${child}`] === "on";
  const cnt = (v) => (typeof v === "string" && /^\d{1,9}$/.test(v) ? Number(v) : typeof v === "number" ? v : undefined);

  const results = {};
  const gates = {};
  const skipped = (step, why) => rec({ step, skipped: true, reason: why });
  let wsPath = null,
    sessionKey = null,
    agentKey = null,
    H = null,
    Hform = null;

  // One streamed turn. abortAfterDelta sends Stop after the first delta. dropAfterDelta closes the
  // reader without calling abort, as a client disconnect does. media names uploaded references.
  // Message text is sent but never logged.
  async function turn({ message, key, agent, abortAfterDelta = false, dropAfterDelta = false, media = null, timeoutMs = 180000 }) {
    const payload = { agent_key: agent, message, ...(key ? { session_key: key } : {}), ...(media ? { media } : {}) };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const info = {
      events: [],
      deltaChars: 0,
      completedChars: 0,
      terminal: null,
      timedOut: false,
      firstDelta: false,
      abortStatus: null,
      abortBody: null,
      droppedAfterDelta: false,
      stoppedKeys: null,
      completedKeys: null,
    };
    const t0 = Date.now();
    let reader = null;
    try {
      const s = await req(`${wsPath}/chat/stream`, {
        method: "POST",
        headers: { ...H(true), accept: "text/event-stream" },
        body: JSON.stringify(payload),
        signal: ctl.signal,
      });
      info.openStatus = s.status;
      info.ctype = s.headers.get("content-type");
      info.withSessionKey = !!key;
      if (!(s.ok && /event-stream/.test(s.headers.get("content-type") || ""))) {
        info.nonStream = shape(await body(s));
        return info;
      }
      reader = s.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      outer: for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
        for (let e = buf.indexOf("\n\n"); e >= 0; e = buf.indexOf("\n\n")) {
          const block = buf.slice(0, e);
          buf = buf.slice(e + 2);
          let ev = "message";
          const data = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) ev = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          }
          if (!data.length) continue;
          let d = null;
          try {
            d = JSON.parse(data.join("\n"));
          } catch {}
          const keys = isObj(d) ? Object.keys(d).sort().join(",") : "non-json";
          const last = info.events[info.events.length - 1];
          if (last && last.event === ev && last.keys === keys) last.n++;
          else info.events.push({ event: ev, keys, n: 1 });
          if (ev === "message.delta" && typeof d?.delta === "string") {
            info.deltaChars += d.delta.length;
            if (!info.firstDelta) {
              info.firstDelta = true;
              if (abortAfterDelta) {
                const ar = await req(`${wsPath}/chat/abort`, {
                  method: "POST",
                  headers: H(true),
                  body: JSON.stringify({ session_key: key, agent_key: agent }),
                });
                info.abortStatus = ar.status;
                info.abortBody = shape(await body(ar));
              }
              if (dropAfterDelta) {
                info.droppedAfterDelta = true;
                break outer;
              }
            }
          }
          if (ev === "message.completed") {
            info.completedKeys = isObj(d) ? Object.keys(d).sort() : null;
            if (typeof d?.message?.content === "string") info.completedChars = d.message.content.length;
          }
          if (ev === "chat.stopped") info.stoppedKeys = isObj(d) ? Object.keys(d).sort() : null;
          if (ev === "chat.error") info.errorCode = typeof d?.code === "string" ? d.code : null;
          if (["message.completed", "chat.error", "chat.stopped"].includes(ev)) {
            info.terminal = ev;
            break outer;
          }
        }
      }
    } catch (e) {
      info.timedOut = ctl.signal.aborted;
      info.exception = String(e.name);
    } finally {
      clearTimeout(timer);
      try {
        if (reader) await reader.cancel();
      } catch {}
    }
    info.ms = Date.now() - t0;
    return info;
  }

  // One upload to the chat media route: a single `file` part, the account and CSRF headers, and no
  // JSON content type. Uploads are either a FormData body (`bytes`) or a paced multipart stream
  // (`paced`, `total` bytes in chunks with a delay). The paced form lets a client-side abort at
  // abortAfterMs land mid-upload, and reports how many bytes were sent before the request ended.
  // Logs the status, the error code and the answer's key names only. The stored path and the file
  // name are kept in memory for the turn and never logged.
  const PACED_CHUNK = 1024 * 1024;
  const PACED_DELAY_MS = 100;
  function pacedMultipart(boundary, name, type, total, progress) {
    const enc = new TextEncoder();
    let stage = "head";
    return new ReadableStream({
      async pull(controller) {
        if (stage === "head") {
          stage = "body";
          controller.enqueue(
            enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
          );
          return;
        }
        if (stage === "body") {
          if (progress.sent < total) {
            await new Promise((res) => setTimeout(res, PACED_DELAY_MS));
            const n = Math.min(PACED_CHUNK, total - progress.sent);
            progress.sent += n;
            controller.enqueue(new Uint8Array(n).fill(97));
            return;
          }
          stage = "tail";
        }
        controller.enqueue(enc.encode(`\r\n--${boundary}--\r\n`));
        controller.close();
      },
    });
  }

  async function uploadFile({ name, type, bytes, paced = false, total = 0, abortAfterMs }) {
    const progress = { sent: 0 };
    let payload;
    let headers;
    if (paced) {
      const boundary = `----smoke${crypto.randomUUID()}`;
      payload = { body: pacedMultipart(boundary, name, type, total, progress), duplex: "half" };
      headers = { ...Hform(), "content-type": `multipart/form-data; boundary=${boundary}` };
    } else {
      const form = new FormData();
      form.append("file", new Blob([bytes], { type }), name);
      payload = { body: form };
      headers = Hform();
    }
    const ctl = new AbortController();
    const timer = abortAfterMs === undefined ? null : setTimeout(() => ctl.abort(), abortAfterMs);
    const t0 = Date.now();
    try {
      const res = await req(`${wsPath}/chat/media`, { method: "POST", headers, ...payload, signal: ctl.signal });
      const b = await body(res);
      const ok = res.ok && typeof b?.path === "string" && typeof b?.filename === "string";
      const ref = ok
        ? { path: b.path, filename: b.filename, ...(typeof b.mime_type === "string" ? { mime_type: b.mime_type } : {}) }
        : null;
      return {
        ok,
        status: res.status,
        code: typeof b?.error?.code === "string" ? b.error.code : null,
        keys: isObj(b) ? Object.keys(b).sort() : null,
        ref,
        ms: Date.now() - t0,
      };
    } catch (e) {
      return {
        ok: false,
        status: null,
        aborted: ctl.signal.aborted,
        exception: String(e.name),
        sentBytes: paced ? progress.sent : null,
        ms: Date.now() - t0,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  try {
    // 1. sign-in
    let r = await follow(
      `${APP}/bff/auth/login?return_to=/`,
      "login",
      (n) => n.host === new URL(IDP).host && n.pathname === "/" && n.searchParams.has("returnTo"),
    );
    const signInPage = r.stoppedAt;
    if (!signInPage) throw new Error("did not reach the sign-in page");
    const returnTo = signInPage.searchParams.get("returnTo");
    let pr = await req(signInPage.href);
    await pr.text();
    rec({ step: "idp.page", status: pr.status });
    pr = await req(`${IDP}${IDP_PASSWORD_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: IDP, referer: signInPage.href, "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD, returnTo }),
    });
    const pb = await body(pr);
    rec({ step: "idp.password", status: pr.status, shape: shape(pb), idpCookies: cookieNames(IDP) });
    if (!pr.ok || typeof pb.redirectTo !== "string")
      throw new Error(`password sign-in refused: ${typeof pb.error === "string" ? pb.error : "no redirect"}`);
    r = await follow(new URL(pb.redirectTo, IDP).href, "authorize");
    const chatCookies = cookieNames(APP);
    results.signIn = chatCookies.includes("__Host-dewee_session");
    rec({ step: "1.sign-in", pass: results.signIn, chatCookies });
    if (!results.signIn) throw new Error("no BFF session cookie");

    // 2. session and me
    let s = await req(`${APP}/bff/session`, { headers: { "sec-fetch-site": "same-origin" } });
    let sb = await body(s);
    rec({ step: "2.session", status: s.status, shape: shape(sb), signedIn: !!sb.session });
    results.session = s.status === 200 && !!sb.session && typeof sb.csrfToken === "string";
    const account = encodeURIComponent(sb.session?.user?.id ?? "");
    const csrf = sb.csrfToken;
    H = (post) => ({
      "x-dewee-account": account,
      "sec-fetch-site": "same-origin",
      ...(post ? { origin: APP, "x-dewee-csrf": csrf, "content-type": "application/json" } : {}),
    });
    Hform = () => ({ "x-dewee-account": account, "sec-fetch-site": "same-origin", origin: APP, "x-dewee-csrf": csrf });
    s = await req(`${APP}/bff/api/me`, { headers: H(false) });
    sb = await body(s);
    rec({ step: "2.me", status: s.status, shape: shape(sb) });
    results.me = s.status === 200;

    // 3. workspaces, then the open workspace's capability read
    s = await req(`${APP}/bff/api/workspaces?fresh=1`, { headers: H(false) });
    const wb = await body(s);
    rec({ step: "3.workspaces", status: s.status, shape: shape(wb) });
    const list = Array.isArray(wb?.workspaces) ? wb.workspaces : [];
    const ws = list.find((w) => w && w.name === WORKSPACE) ?? null;
    rec({
      step: "3.smoke-workspace",
      count: list.length,
      found: !!ws,
      statusOpen: ws ? ws.status === "active" || ws.status === "ready" : null,
    });
    results.workspaces = s.status === 200 && !!ws;
    if (!ws) throw new Error("the SMOKE_WORKSPACE workspace is not in the list");
    wsPath = `${APP}/bff/api/workspaces/${encodeURIComponent(ws.id)}`;
    s = await req(`${wsPath}/capabilities`, { headers: H(false) });
    const cb = await body(s);
    const states = capabilityStates(cb);
    gates.runStatus = childOn(states, "run_status");
    gates.attachments = childOn(states, "attachments");
    rec({
      step: "3.capabilities",
      status: s.status,
      shape: shape(cb),
      chatState: states?.chat ?? null,
      runStatus: gates.runStatus,
      attachments: gates.attachments,
    });
    results.capabilities = s.status === 200 && states !== null;

    // 4. agents and an existing conversation
    s = await req(`${wsPath}/agents`, { headers: H(false) });
    const ab = await body(s);
    rec({ step: "4.agents", status: s.status, shape: shape(ab) });
    const agents = (Array.isArray(ab?.agents) ? ab.agents : []).filter(
      (a) => a && typeof a.key === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(a.key),
    );
    rec({ step: "4.agent-statuses", count: agents.length, statuses: agents.map((a) => a.status ?? null) });
    results.agents = s.status === 200 && agents.length > 0;
    if (!agents.length) throw new Error("no agent available");
    const active = (a) => /active|ready|online/i.test(String(a.status));
    const ordered = [...agents.filter(active), ...agents.filter((a) => !active(a))];
    for (const a of ordered.slice(0, 8)) {
      s = await req(`${wsPath}/sessions?agent_key=${encodeURIComponent(a.key)}&limit=1`, { headers: H(false) });
      const sl = await body(s);
      const first = Array.isArray(sl?.sessions) ? sl.sessions[0] : null;
      rec({ step: "4.sessions", status: s.status, shape: shape(sl), hasConversation: !!(first && typeof first.key === "string") });
      if (first && typeof first.key === "string") {
        agentKey = a.key;
        sessionKey = first.key;
        break;
      }
    }
    // The relay cannot start an empty conversation, so the smoke needs one that already exists.
    if (!sessionKey) throw new Error("no existing conversation in the smoke workspace: open one with the smoke agent, then re-run");
    agentKey = agentKey ?? ordered[0].key;

    // 5a. history paging: the log length, the newest page, then the page before it
    const historyRead = async (cursor, limit) => {
      const hs = await req(`${wsPath}/chat/history`, {
        method: "POST",
        headers: H(true),
        body: JSON.stringify({ session_key: sessionKey, cursor: String(cursor), limit }),
      });
      return { status: hs.status, b: await body(hs) };
    };
    const messagesOf = (b) => (Array.isArray(b?.messages) ? b.messages.length : null);
    {
      const probe = await historyRead(HISTORY_PAST_END, 1);
      const length = cnt(probe.b?.next_cursor);
      const start = Math.max(0, (length ?? 0) - HISTORY_PAGE);
      const newest = await historyRead(start, HISTORY_PAGE);
      const olderStart = Math.max(0, start - HISTORY_PAGE);
      const older = start > 0 ? await historyRead(olderStart, start - olderStart) : null;
      rec({
        step: "5a.history",
        probeStatus: probe.status,
        length: length ?? null,
        newestStatus: newest.status,
        newestMessages: messagesOf(newest.b),
        olderStatus: older ? older.status : null,
        olderMessages: older ? messagesOf(older.b) : null,
      });
      results.history =
        probe.status === 200 &&
        newest.status === 200 &&
        messagesOf(newest.b) !== null &&
        (!older || (older.status === 200 && messagesOf(older.b) !== null));
    }

    // 5b. send and streamed reply
    const t1 = await turn({ message: "smoke ping, reply with ok", key: sessionKey, agent: agentKey });
    rec({ step: "5b.chat", ...t1 });
    results.chat = t1.terminal === "message.completed" && (t1.completedChars > 0 || t1.deltaChars > 0);

    // 5c. Stop: a longer answer, Stop after the first delta, expect chat.stopped. Right after the
    // Stop the payload is checked: the contract ends a stopped stream with an empty chat.stopped {},
    // and clients get no stop reason. This check does not depend on the run-status gate.
    const t2 = await turn({ message: "smoke stop check, write a long answer", key: sessionKey, agent: agentKey, abortAfterDelta: true });
    rec({ step: "5c.stop", ...t2 });
    results.stop = t2.firstDelta && t2.abortStatus >= 200 && t2.abortStatus < 300 && t2.terminal === "chat.stopped";
    if (!t2.firstDelta) rec({ step: "5c.stop", note: "no delta before the run ended; Stop not exercised" });
    results.stopPayloadEmpty = Array.isArray(t2.stoppedKeys) && t2.stoppedKeys.length === 0;
    rec({ step: "5c.stop-payload", stoppedKeys: t2.stoppedKeys, empty: results.stopPayloadEmpty });
    // Gated: once run status is on, the run must report not running after the Stop.
    if (!gates.runStatus) skipped("5c.stop-run-ended", "capability chat.run_status not on");
    else {
      let running = null;
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const ss = await req(`${wsPath}/sessions/${encodeURIComponent(sessionKey)}/status`, { headers: H(false) });
        const sb3 = await body(ss);
        running = typeof sb3?.running === "boolean" ? sb3.running : null;
        if (running !== true) break;
        await new Promise((res) => setTimeout(res, 1000));
      }
      rec({ step: "5c.stop-run-ended", runningAfterStop: running });
      results.stopRunEnded = running === false;
    }

    // 5d. re-attach after a disconnect: drop the reader without abort, poll run status until it
    // ends, then confirm the answer through history (no second send). Gated with run status.
    if (!gates.runStatus) skipped("5d.reattach", "capability chat.run_status not on");
    else {
      const t3 = await turn({
        message: "smoke reattach check, write a long answer",
        key: sessionKey,
        agent: agentKey,
        dropAfterDelta: true,
      });
      rec({ step: "5d.disconnect", droppedAfterDelta: t3.droppedAfterDelta, firstDelta: t3.firstDelta, events: t3.events });
      let running = null,
        statusCode = null,
        polls = 0;
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        const ss = await req(`${wsPath}/sessions/${encodeURIComponent(sessionKey)}/status`, { headers: H(false) });
        const sb2 = await body(ss);
        statusCode = ss.status;
        polls++;
        running = typeof sb2?.running === "boolean" ? sb2.running : null;
        rec({ step: "5d.status", poll: polls, status: ss.status, running, shape: shape(sb2) });
        if (running !== true) break;
        await new Promise((res) => setTimeout(res, 3000));
      }
      // The answer must have completed after the disconnect: the newest history page ends with a
      // non-empty assistant reply. A run the server aborted on disconnect would leave none.
      const probe = await historyRead(HISTORY_PAST_END, 1);
      const length = cnt(probe.b?.next_cursor) ?? 0;
      const newest = await historyRead(Math.max(0, length - HISTORY_PAGE), HISTORY_PAGE);
      const msgs = Array.isArray(newest.b?.messages) ? newest.b.messages : [];
      const last = msgs[msgs.length - 1];
      const replyDone = last?.role === "assistant" && typeof last.content === "string" && last.content.length > 0;
      rec({ step: "5d.resume-history", length, newestStatus: newest.status, lastRole: last?.role ?? null, replyDone });
      results.reattach = t3.droppedAfterDelta && statusCode === 200 && running === false && replyDone;
    }

    // 5e. attachments (gated with chat.attachments): upload a text file, send a turn that names it,
    // send the same reference again and expect a refusal, cancel a 9 MB upload after 150 ms, retry
    // it to the end, send 11 MB and expect 413, and record an .exe upload without judging it.
    if (!gates.attachments) skipped("5e.attachments", "capability chat.attachments not on");
    else {
      const note = new TextEncoder().encode("Smoke note for the attachment check.\n");
      const up = await uploadFile({ name: "smoke-note.txt", type: "text/plain", bytes: note });
      rec({ step: "5e.upload", status: up.status, ok: up.ok, keys: up.keys, ms: up.ms });
      results.attachUpload = up.ok;
      if (up.ok) {
        const sent = await turn({ message: "smoke attachment check, reply with ok", key: sessionKey, agent: agentKey, media: [up.ref] });
        rec({ step: "5e.send", ...sent });
        results.attachSend = sent.terminal === "message.completed" && (sent.completedChars > 0 || sent.deltaChars > 0);
        // A reference is good for the next turn that uses it, so a second use must be refused.
        const reuse = await turn({
          message: "smoke attachment reuse check",
          key: sessionKey,
          agent: agentKey,
          media: [up.ref],
          timeoutMs: 60000,
        });
        rec({
          step: "5e.reuse",
          openStatus: reuse.openStatus ?? null,
          nonStream: reuse.nonStream ?? null,
          terminal: reuse.terminal,
          errorCode: reuse.errorCode ?? null,
        });
        results.attachReuseRefused = reuse.openStatus >= 400 || reuse.terminal === "chat.error";
      } else {
        results.attachSend = false;
        results.attachReuseRefused = false;
      }
      const cancelled = await uploadFile({
        name: "smoke-cancel.bin",
        type: "application/octet-stream",
        paced: true,
        total: 9 * 1024 * 1024,
        abortAfterMs: 150,
      });
      // A cancelled upload must hand back no reference. Whether the server kept a partial copy is not
      // observable from the client, so the retry below is the server-side check that the name is still usable.
      rec({
        step: "5e.cancel",
        aborted: cancelled.aborted === true,
        exception: cancelled.exception ?? null,
        status: cancelled.status,
        sentBytes: cancelled.sentBytes,
        refReturned: cancelled.ref != null,
        serverPartialVisible: false,
      });
      results.attachCancel = cancelled.aborted === true;
      results.attachCancelNoRef = cancelled.ref == null;
      const retried = await uploadFile({ name: "smoke-cancel.bin", type: "application/octet-stream", paced: true, total: 9 * 1024 * 1024 });
      rec({ step: "5e.retry", status: retried.status, ok: retried.ok, ms: retried.ms });
      results.attachRetry = retried.ok;
      // 11 MiB is streamed, so the server may answer 413 or drop the connection once it passes the cap.
      // Either counts, but a reset only counts when more than the cap was sent first.
      const over = await uploadFile({ name: "smoke-over.bin", type: "application/octet-stream", paced: true, total: 11 * 1024 * 1024 });
      const overReset = over.status === null && over.aborted === false && over.sentBytes > MEDIA_CAP;
      const overVia = over.status === 413 ? "413" : overReset ? "reset-after-cap" : null;
      rec({
        step: "5e.over-cap",
        status: over.status,
        code: over.code,
        cap: MEDIA_CAP,
        sentBytes: over.sentBytes,
        exception: over.exception ?? null,
        via: overVia,
      });
      results.attachOverCap = overVia !== null;
      const exe = await uploadFile({ name: "smoke.exe", type: "application/x-msdownload", bytes: new Uint8Array([77, 90, 0, 0]) });
      rec({ step: "5e.exe-recorded", status: exe.status, code: exe.code });
    }
  } catch (e) {
    results.error = true;
    rec({ error: String(e.message).slice(0, 200) });
  } finally {
    // 6. logout, whenever a session was opened
    if (cookieNames(APP).includes("__Host-dewee_session")) {
      try {
        let s = await req(`${APP}/bff/session`, { headers: { "sec-fetch-site": "same-origin" } });
        let sb = await body(s);
        const H6 = {
          "x-dewee-account": encodeURIComponent(sb.session?.user?.id ?? ""),
          "sec-fetch-site": "same-origin",
          origin: APP,
          "x-dewee-csrf": sb.csrfToken ?? "",
          "content-type": "application/json",
        };
        s = await req(`${APP}/bff/auth/logout`, { method: "POST", headers: H6 });
        const lb = await body(s);
        rec({
          step: "6.logout",
          status: s.status,
          body: lb && typeof lb.signedOut === "boolean" ? { signedOut: lb.signedOut, revoked: lb.revoked } : shape(lb),
          chatCookiesAfter: cookieNames(APP),
        });
        s = await req(`${APP}/bff/session`, { headers: { "sec-fetch-site": "same-origin" } });
        sb = await body(s);
        rec({ step: "6.session-after", status: s.status, shape: shape(sb), signedIn: !!sb.session });
        results.logout = lb.signedOut === true && lb.revoked === true && !sb.session;
      } catch (e) {
        results.logout = false;
        rec({ step: "6.error", msg: String(e.message).slice(0, 200) });
      }
    } else {
      results.logout = false;
    }
    const gatedKeys = {
      reattach: gates.runStatus,
      stopRunEnded: gates.runStatus,
      attachUpload: gates.attachments,
      attachSend: gates.attachments,
      attachReuseRefused: gates.attachments,
      attachCancel: gates.attachments,
      attachCancelNoRef: gates.attachments,
      attachRetry: gates.attachments,
      attachOverCap: gates.attachments,
    };
    const summary = {};
    for (const [k, v] of Object.entries(results)) if (!(k in gatedKeys)) summary[k] = v;
    for (const [k, on] of Object.entries(gatedKeys)) summary[k] = on ? (results[k] ?? false) : "skipped";
    rec({ results: summary });
    const requiredOk = REQUIRED.every((k) => results[k] === true);
    const gatedOk = Object.entries(gatedKeys).every(([k, on]) => !on || results[k] === true);
    const ok = !results.error && requiredOk && gatedOk;
    rec({ outcome: ok ? "pass" : "fail", failedRequired: REQUIRED.filter((k) => results[k] !== true) });
    process.exitCode = ok ? 0 : 1;
  }
}
