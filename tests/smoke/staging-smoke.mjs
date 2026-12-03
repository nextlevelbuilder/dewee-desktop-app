// Dewee Chat web staging smoke. Staging only; never point it at production.
//
// Required environment (read by the launcher, never committed):
//   STAGING_WEB_ORIGIN   https origin of the staging web app
//   STAGING_IDP_ORIGIN   https origin of the staging sign-in
//   SMOKE_EMAIL_REF      vault ref that holds the smoke account's email
//   SMOKE_PASSWORD_REF   vault ref that holds the smoke account's password
// Optional: SMOKE_EVIDENCE_DIR, where step lines are saved (default .smoke-evidence/<stamp>).
//
// Usage: node tests/smoke/staging-smoke.mjs
//
// The launcher re-runs this file under `ak secrets run`, which releases the two refs as
// SMOKE_EMAIL and SMOKE_PASSWORD. `ak` rebuilds the child environment, so the origins and the
// evidence dir travel as arguments. Without the environment values, or without the released
// credentials, the script exits 2 before it sends any request.
//
// Output is statuses, body shapes, event names and key sets only. Cookies, tokens, passwords,
// message text and attachment references are never written.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HISTORY_PAGE = 200;
const HISTORY_PAST_END = "999999999";
const _STATES = new Set(["on", "off", "scope_required", "forbidden", "unsupported"]);
const STAMP = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Saigon" }).replace(/[: ]/g, "-");

const fail = (code, message) => {
  console.error(message);
  process.exit(code);
};
const httpsOrigin = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && (u.pathname === "/" || u.pathname === "") ? u.origin : null;
  } catch {
    return null;
  }
};

// Launcher: outside ak, with the environment set. Releases the refs through ak and re-runs this file.
if (!process.env.SMOKE_EMAIL && !process.env.SMOKE_PASSWORD) {
  const web = httpsOrigin(process.env.STAGING_WEB_ORIGIN ?? "");
  const idp = httpsOrigin(process.env.STAGING_IDP_ORIGIN ?? "");
  const emailRef = process.env.SMOKE_EMAIL_REF ?? "";
  const passwordRef = process.env.SMOKE_PASSWORD_REF ?? "";
  if (!web || !idp) fail(2, "staging-smoke: STAGING_WEB_ORIGIN and STAGING_IDP_ORIGIN must be https origins. Nothing was sent.");
  if (!emailRef || !passwordRef) fail(2, "staging-smoke: SMOKE_EMAIL_REF and SMOKE_PASSWORD_REF must name vault refs. Nothing was sent.");
  const evidence = process.env.SMOKE_EVIDENCE_DIR
    ? resolve(process.env.SMOKE_EVIDENCE_DIR)
    : resolve(dirname(SELF), "..", "..", ".smoke-evidence", STAMP);
  const args = [
    "secrets",
    "run",
    "--env",
    `SMOKE_EMAIL=${emailRef}`,
    "--env",
    `SMOKE_PASSWORD=${passwordRef}`,
    "--",
    process.execPath,
    SELF,
    "--web-origin",
    web,
    "--idp-origin",
    idp,
    "--out",
    evidence,
  ];
  const child = spawn("ak", args, { stdio: "inherit", shell: false });
  child.on("error", (e) => fail(2, `staging-smoke: could not start ak: ${e.message}`));
  child.on("exit", (code) => process.exit(code ?? 1));
} else {
  runSmoke();
}

async function runSmoke() {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const APP = httpsOrigin(flag("--web-origin") ?? "");
  const IDP = httpsOrigin(flag("--idp-origin") ?? "");
  const OUT = flag("--out");
  const EMAIL = process.env.SMOKE_EMAIL,
    PASSWORD = process.env.SMOKE_PASSWORD;
  if (!EMAIL || !PASSWORD) fail(2, "staging-smoke: credentials were not released. Run through the launcher, which uses ak secrets run.");
  if (!APP || !IDP || !OUT) fail(2, "staging-smoke: missing --web-origin, --idp-origin or --out.");
  mkdirSync(OUT, { recursive: true });

  const rec = (o) => {
    const line = JSON.stringify(o);
    console.log(line);
    appendFileSync(join(OUT, "steps.jsonl"), `${line}\n`);
  };
  const jar = new Map();
  function store(url, res) {
    const h = new URL(url).host;
    const m = jar.get(h) || new Map();
    for (const c of res.headers.getSetCookie()) {
      const nv = c.split(";")[0];
      const i = nv.indexOf("=");
      const k = nv.slice(0, i).trim(),
        v = nv.slice(i + 1).trim();
      if (!v || /Max-Age=0/i.test(c)) m.delete(k);
      else m.set(k, v);
    }
    jar.set(h, m);
  }
  const cookie = (url) => {
    const m = jar.get(new URL(url).host);
    return m ? [...m].map(([k, v]) => `${k}=${v}`).join("; ") : "";
  };
  const cookieNames = (origin) => [...(jar.get(new URL(origin).host) || new Map()).keys()];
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
  async function req(url, init = {}) {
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

  // Uploads one small text file to the workspace and returns its reference. The reference is kept
  // in memory and never logged.
  async function uploadFile(label) {
    const form = new FormData();
    form.append("file", new Blob([`staging smoke attachment ${label}\n`], { type: "text/plain" }), "smoke-note.txt");
    const up = await req(`${wsPath}/chat/media`, { method: "POST", headers: Hform(), body: form });
    const ub = await body(up);
    const ok = up.status === 201 && typeof ub?.path === "string" && typeof ub?.filename === "string";
    rec({ step: `5e.upload.${label}`, status: up.status, shape: shape(ub), ok });
    return ok ? { path: ub.path, filename: ub.filename, mime_type: typeof ub.mime_type === "string" ? ub.mime_type : undefined } : null;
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
    pr = await req(`${IDP}/api/auth/password`, {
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
    const ws = list.find((w) => w && w.name === "Client Smoke") ?? null;
    rec({
      step: "3.smoke-workspace",
      count: list.length,
      found: !!ws,
      statusOpen: ws ? ws.status === "active" || ws.status === "ready" : null,
    });
    results.workspaces = s.status === 200 && !!ws;
    if (!ws) throw new Error("workspace Client Smoke not in list");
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
    if (!agentKey) {
      agentKey = ordered[0].key;
      rec({ step: "4.no-existing-conversation", note: "sending without session_key" });
    }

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
    if (!sessionKey) skipped("5a.history", "no existing conversation to page");
    else {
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

    // 5c. Stop: a longer answer, Stop after the first delta, expect chat.stopped
    const t2 = await turn({ message: "smoke stop check, write a long answer", key: sessionKey, agent: agentKey, abortAfterDelta: true });
    rec({ step: "5c.stop", ...t2 });
    results.stop = t2.firstDelta && t2.abortStatus >= 200 && t2.abortStatus < 300 && t2.terminal === "chat.stopped";
    if (!t2.firstDelta) rec({ step: "5c.stop", note: "no delta before the run ended; Stop not exercised" });

    // 5d. re-attach after a disconnect: drop the reader without abort, poll run status until it
    // ends, then confirm the answer through history (no second send).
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

    // 5e. attachments: upload, send with the file, cancel the turn, upload again and retry (gated)
    if (!gates.attachments) skipped("5e.attachments", "capability chat.attachments not on");
    else {
      const up1 = await uploadFile("first");
      const cancelled = up1
        ? await turn({ message: "smoke attachment cancel check", key: sessionKey, agent: agentKey, abortAfterDelta: true, media: [up1] })
        : null;
      if (cancelled)
        rec({ step: "5e.cancel", firstDelta: cancelled.firstDelta, abortStatus: cancelled.abortStatus, terminal: cancelled.terminal });
      const up2 = await uploadFile("retry");
      const retried = up2
        ? await turn({ message: "smoke attachment retry check, reply with ok", key: sessionKey, agent: agentKey, media: [up2] })
        : null;
      if (retried)
        rec({ step: "5e.retry", terminal: retried.terminal, completedChars: retried.completedChars, deltaChars: retried.deltaChars });
      results.attachments =
        !!cancelled &&
        cancelled.firstDelta &&
        cancelled.abortStatus >= 200 &&
        cancelled.abortStatus < 300 &&
        cancelled.terminal === "chat.stopped" &&
        !!retried &&
        retried.terminal === "message.completed";
    }

    // 5f. outcome after Stop (gated with run status). The upstream contract ends a stopped stream with
    // an empty chat.stopped {} and does not expose a stop reason to clients (the reason is only in the
    // server audit), so this step asserts the documented outcome and does not look for a reason field.
    // It passes when the payload is empty and the run-status read then reports the run as not running.
    if (!gates.runStatus) skipped("5f.stop-outcome", "capability chat.run_status not on");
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
      const emptyPayload = Array.isArray(t2.stoppedKeys) && t2.stoppedKeys.length === 0;
      rec({ step: "5f.stop-outcome", stoppedKeys: t2.stoppedKeys, emptyPayload, runningAfterStop: running });
      results.stopReason = emptyPayload && running === false;
    }
  } catch (e) {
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
        rec({ step: "6.error", msg: String(e.message).slice(0, 200) });
      }
    }
    const gated = (key, on) => (on ? (results[key] ?? false) : "skipped");
    rec({
      results: {
        ...results,
        reattach: gated("reattach", gates.runStatus),
        stopReason: gated("stopReason", gates.runStatus),
        attachments: gated("attachments", gates.attachments),
      },
    });
    const passed = Object.entries({ ...results })
      .filter(([k]) => !["reattach", "stopReason", "attachments"].includes(k))
      .every(([, v]) => v === true);
    const gatedOk =
      (!gates.runStatus || (results.reattach === true && results.stopReason === true)) &&
      (!gates.attachments || results.attachments === true);
    process.exitCode = passed && gatedOk ? 0 : 1;
  }
}
