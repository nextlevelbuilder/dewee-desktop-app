// Linux logout hold e2e: the desktop app under a real GNOME session manager.
//
// Runs inside its own session bus and X server (see linux-logout-e2e.yml):
//   dbus-run-session -- node run.mjs --app <debug demo build> --out <dir>
// with DISPLAY set to a running Xvfb. It starts `gnome-session` with an empty session (no
// shell, no other clients), drives the app's WebView through tauri-driver (W3C WebDriver,
// WebKitWebDriver underneath) and reads the session manager's inhibitors over D-Bus.
//
// Checks:
//   1. Nothing unsent: the app holds nothing, and the session is not inhibited.
//   2. A draft: the app holds logouts back with its sentence (flag 1, logout).
//   3. The draft is gone: the hold is released.
//   4. A draft again, then a logout: the session stays, the app stays, the hold and its
//      sentence are still listed.
//   5. A new session, nothing unsent, then a logout: the session ends.
//
// Usage: node run.mjs --app <path to dewee-desktop> [--out <dir>] [--driver tauri-driver]

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    app: { type: "string", default: resolve(here, "../../../apps/desktop/src-tauri/target/debug/dewee-desktop") },
    out: { type: "string", default: resolve(here, "out") },
    driver: { type: "string", default: "tauri-driver" },
  },
});

const APP_ID = "sh.dewee.desktop";
const DRAFT = "unsent draft from the linux runner";
const REASONS = ["Dewee has 1 draft that would be lost.", "Dewee còn 1 bản nháp sẽ bị mất."];
const DRIVER = "http://127.0.0.1:4444";
const ELEMENT = "element-6066-11e4-a52f-4a3c4b2c8fa1";
const SM = ["org.gnome.SessionManager", "/org/gnome/SessionManager"];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

mkdirSync(options.out, { recursive: true });
const data = join(options.out, "xdg-data");
mkdirSync(join(data, "gnome-session", "sessions"), { recursive: true });
writeFileSync(join(data, "gnome-session", "sessions", "dewee-test.session"), "[GNOME Session]\nName=Dewee test\nRequiredComponents=\n");
process.env.XDG_DATA_HOME = data;
process.env.XDG_CONFIG_HOME = join(options.out, "xdg-config");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

// --- The session manager, over D-Bus.

function gdbus(method, path = SM[1], ...args) {
  try {
    return execFileSync("gdbus", ["call", "--session", "--dest", SM[0], "--object-path", path, "--method", method, ...args], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
  } catch (error) {
    return `error: ${String(error.stderr ?? error.message).trim()}`;
  }
}

const quoted = (reply) => /'((?:[^'\\]|\\.)*)'/.exec(reply)?.[1] ?? reply;

function inhibitors() {
  const paths = gdbus("org.gnome.SessionManager.GetInhibitors").match(/\/org\/gnome\/SessionManager\/Inhibitor\d+/g) ?? [];
  return paths.map((path) => ({
    app: quoted(gdbus("org.gnome.SessionManager.Inhibitor.GetAppId", path)),
    reason: quoted(gdbus("org.gnome.SessionManager.Inhibitor.GetReason", path)),
    flags: Number(/uint32 (\d+)/.exec(gdbus("org.gnome.SessionManager.Inhibitor.GetFlags", path))?.[1] ?? -1),
  }));
}

const ours = () => inhibitors().filter((inhibitor) => inhibitor.app === APP_ID);
const inhibited = () => gdbus("org.gnome.SessionManager.IsInhibited", SM[1], "1") === "(true,)";

function owned() {
  try {
    return execFileSync(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.DBus",
        "--object-path",
        "/org/freedesktop/DBus",
        "--method",
        "org.freedesktop.DBus.NameHasOwner",
        SM[0],
      ],
      { encoding: "utf8" },
    ).includes("true");
  } catch {
    return false;
  }
}

async function startSession(name) {
  const session = spawn("gnome-session", ["--session=dewee-test", "--builtin", "--disable-acceleration-check"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  session.stdout.on("data", (chunk) => log.push(chunk));
  session.stderr.on("data", (chunk) => log.push(chunk));
  session.ended = new Promise((done) => session.on("exit", (code, signal) => done(signal ?? code)));
  session.saveLog = () => writeFileSync(join(options.out, `gnome-session-${name}.log`), Buffer.concat(log));
  for (let i = 0; i < 40 && !owned(); i += 1) await sleep(500);
  if (!owned()) throw new Error("gnome-session did not take its bus name");
  return session;
}

async function ended(session, ms) {
  const result = await Promise.race([session.ended, sleep(ms).then(() => "running")]);
  return result !== "running";
}

async function waitFor(test, ms = 10_000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = test();
    if (value || Date.now() > until) return value;
    await sleep(500);
  }
}

// --- The app, over WebDriver.

async function wd(method, path, body) {
  const response = await fetch(`${DRIVER}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json.value)}`);
  return json.value;
}

async function launch() {
  const { sessionId } = await wd("POST", "/session", {
    capabilities: { alwaysMatch: { "tauri:options": { application: options.app } } },
  });
  const base = `/session/${sessionId}`;
  const find = async (xpath, ms = 60_000) => {
    const until = Date.now() + ms;
    for (;;) {
      try {
        const found = await wd("POST", `${base}/element`, { using: "xpath", value: xpath });
        // The W3C key, or the older one some drivers still send.
        const id = found[ELEMENT] ?? found.ELEMENT ?? Object.values(found)[0];
        if (typeof id !== "string") throw new Error(`no element id in ${JSON.stringify(found)}`);
        return id;
      } catch (error) {
        if (Date.now() > until) {
          // Keep what was on screen, to see why.
          const png = await wd("GET", `${base}/screenshot`).catch(() => null);
          if (png) writeFileSync(join(options.out, "not-found.png"), Buffer.from(png, "base64"));
          const source = await wd("GET", `${base}/source`).catch(() => "");
          writeFileSync(join(options.out, "not-found.html"), String(source));
          const url = await wd("GET", `${base}/url`).catch(() => "unknown");
          throw new Error(`${xpath} not found at ${url}: ${error.message}`);
        }
        await sleep(500);
      }
    }
  };
  const app = {
    async openChat() {
      const link = await find("//a[@href='#/chat']");
      await wd("POST", `${base}/element/${link}/click`, {});
      app.composer = await find("(//textarea)[last()]", 30_000);
    },
    async type(text) {
      await wd("POST", `${base}/element/${app.composer}/value`, { text });
    },
    async clear() {
      // Ctrl+A, then Backspace, as a person would (the composer is a React field).
      await wd("POST", `${base}/element/${app.composer}/value`, { text: "a" });
    },
    async value() {
      return wd("GET", `${base}/element/${app.composer}/property/value`);
    },
    async screenshot(name) {
      const png = await wd("GET", `${base}/screenshot`).catch(() => null);
      if (png) writeFileSync(join(options.out, `${name}.png`), Buffer.from(png, "base64"));
    },
    async quit() {
      await wd("DELETE", base).catch(() => {});
    },
  };
  return app;
}

function running() {
  try {
    execFileSync("pgrep", ["-f", options.app]);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const driverLog = [];
  const driver = spawn(options.driver, [], { stdio: ["ignore", "pipe", "pipe"] });
  driver.stdout.on("data", (chunk) => driverLog.push(chunk));
  driver.stderr.on("data", (chunk) => driverLog.push(chunk));
  try {
    for (let i = 0; i < 40; i += 1) {
      if (
        await fetch(`${DRIVER}/status`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      await sleep(500);
    }

    // Session A: checks 1 to 4.
    let session = await startSession("held");
    let app = await launch();
    await app.openChat();
    await sleep(2000);
    check("1. nothing unsent: the app holds nothing back", ours().length === 0 && !inhibited(), JSON.stringify(inhibitors()));

    await app.type(DRAFT);
    const held = await waitFor(() => ours().find((i) => REASONS.includes(i.reason) && i.flags === 1));
    await app.screenshot("draft");
    check("2. a draft: logouts are held back, with the app's sentence", Boolean(held) && inhibited(), JSON.stringify(inhibitors()));

    await app.clear();
    const released = await waitFor(() => ours().length === 0);
    check(
      "3. the draft is gone: the hold is released",
      released && !inhibited(),
      `value ${JSON.stringify(await app.value())}; ${JSON.stringify(inhibitors())}`,
    );

    await app.type(DRAFT);
    await waitFor(() => ours().length > 0);
    const logout = gdbus("org.gnome.SessionManager.Logout", SM[1], "1");
    const endedA = await ended(session, 10_000);
    const stillHeld = ours();
    await app.screenshot("after-logout");
    check(
      "4. a draft, then a logout: the session stays, the app stays and its hold is still listed",
      !endedA && running() && stillHeld.some((i) => REASONS.includes(i.reason)) && (await app.value()) === DRAFT,
      `logout ${logout}; session ${endedA ? "ended" : "running"}; app ${running() ? "running" : "gone"}; ${JSON.stringify(stillHeld)}`,
    );
    await app.quit();
    session.kill();
    await ended(session, 5000);
    session.saveLog();

    // Session B: check 5.
    session = await startSession("clean");
    app = await launch();
    await app.openChat();
    await sleep(2000);
    const before = inhibitors();
    const logoutB = gdbus("org.gnome.SessionManager.Logout", SM[1], "1");
    const endedB = await ended(session, 10_000);
    check(
      "5. nothing unsent, then a logout: the session ends",
      endedB && before.length === 0,
      `logout ${logoutB}; inhibitors before ${JSON.stringify(before)}; session ${endedB ? "ended" : "running"}`,
    );
    await app.quit();
    if (!endedB) session.kill();
    session.saveLog();
  } finally {
    driver.kill();
    writeFileSync(join(options.out, "tauri-driver.log"), Buffer.concat(driverLog));
    writeFileSync(join(options.out, "results.json"), JSON.stringify(results, null, 2));
  }
  if (results.length !== 5 || results.some((r) => !r.ok)) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
