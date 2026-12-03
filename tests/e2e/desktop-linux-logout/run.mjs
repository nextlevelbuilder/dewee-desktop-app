// Linux logout hold e2e: the installed desktop app under a real GNOME session.
//
// Runs inside its own session bus (see linux-logout-e2e.yml):
//   dbus-run-session -- node run.mjs [--app /usr/bin/dewee-desktop] --out <dir>
// with DISPLAY set to a running Xvfb for the app. The app is the built .deb, installed, so
// its desktop file is where GNOME looks for it; or, with --appimage, the built AppImage,
// integrated the way AppImageLauncher does it: its desktop file copied into the user's
// applications folder as `appimagekit_<md5 of its URI>-<name>.desktop`, with `Exec`
// running the AppImage. For each session the test starts a
// headless GNOME Shell (Wayland, virtual monitor, unsafe mode so it can be read over
// D-Bus) and `gnome-session` with an empty session on the shell's display. It drives the
// app's WebView through tauri-driver (W3C WebDriver, WebKitWebDriver underneath), reads the
// session manager's inhibitors over D-Bus, and reads what the shell shows (its labels,
// and a screenshot) when a logout is asked for.
//
// Checks:
//   1. Nothing unsent: the app holds nothing, and logouts are not inhibited.
//   2. A draft: the app holds logouts with its sentence (flag 1, logout), under the id of
//      its installed (or, for the AppImage, integrated) desktop file.
//   3. The page reloads: the hold that page took is released.
//   4. The draft is gone: nothing is held.
//   5. A draft, then a logout: GNOME's log-out screen lists Dewee and its sentence and
//      counts down; the session waits, the app keeps the draft, and when GNOME's 60-second
//      countdown runs out the session ends anyway (GNOME's own behaviour).
//   6. A new session, nothing unsent, then a logout: the session ends at once.
//
// Usage: node run.mjs [--app <path> | --appimage <path>] [--out <dir>] [--driver tauri-driver]

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { endsWithin, killGroups, startGroup, stopGroup, webdriver } from "./processes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    app: { type: "string", default: "/usr/bin/dewee-desktop" },
    appimage: { type: "string" },
    out: { type: "string", default: resolve(here, "out") },
    driver: { type: "string", default: "tauri-driver" },
  },
});

const config = JSON.parse(readFileSync(resolve(here, "../../../apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
const DRAFT = "unsent draft from the linux runner";
const REASONS = ["Dewee has 1 draft that would be lost.", "Dewee còn 1 bản nháp sẽ bị mất."];
const DRIVER = "http://127.0.0.1:4444";
const ELEMENT = "element-6066-11e4-a52f-4a3c4b2c8fa1";
// W3C WebDriver key codes ("Keyboard actions"), written as escapes so they stay visible.
const KEY = { CONTROL: "\uE009", RELEASE_ALL: "\uE000", BACKSPACE: "\uE003" };
const SM = ["org.gnome.SessionManager", "/org/gnome/SessionManager"];
// gnome-session's AUTOMATIC_ACTION_TIMEOUT; the shell's dialog counts it down.
const GNOME_COUNTDOWN_MS = 60_000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// Every teardown step is bounded: ending the WebDriver session at 30 s, and each process
// group at about 13 s (5 s for its leader, 5 s for the rest, 2 s after KILL, 1 s to see the
// leader exit). In CI the whole teardown takes well under a second. Past this limit
// something unbounded is stuck: every group is killed, and the test reports it and fails.
// CONTROL RUN (a): a short limit, so the watchdog fires in about a minute.
const TEARDOWN_LIMIT_MS = 60_000;

mkdirSync(options.out, { recursive: true });
// The desktop's own folders live outside --out: its runtime folder holds sockets, which
// are not evidence.
const desktopHome = mkdtempSync(join(tmpdir(), "dewee-gnome-"));
const data = join(desktopHome, "data");
const runtime = join(desktopHome, "runtime");
mkdirSync(join(data, "gnome-session", "sessions"), { recursive: true });
mkdirSync(runtime, { recursive: true, mode: 0o700 });
writeFileSync(join(data, "gnome-session", "sessions", "dewee-test.session"), "[GNOME Session]\nName=Dewee test\nRequiredComponents=\n");
// The shell and the session manager share a display of their own; the app stays on Xvfb.
const desktopEnv = {
  ...process.env,
  XDG_DATA_HOME: data,
  XDG_CONFIG_HOME: join(desktopHome, "config"),
  XDG_RUNTIME_DIR: runtime,
  DISPLAY: ":0",
  WAYLAND_DISPLAY: "wayland-0",
};

/**
 * Integrates the AppImage as AppImageLauncher does: its own desktop file, copied into the
 * user's applications folder (which the shell and the app share) under
 * `appimagekit_<md5 of file://path>-<name>.desktop`, with `Exec` running the AppImage.
 */
function integrate(appimage) {
  const extracted = mkdtempSync(join(tmpdir(), "dewee-appimage-"));
  // Whole: the desktop file at its root is a link into usr/share/applications.
  execFileSync(appimage, ["--appimage-extract"], { cwd: extracted, stdio: "ignore" });
  const root = join(extracted, "squashfs-root");
  const file = readdirSync(root).find((name) => name.endsWith(".desktop"));
  if (!file) throw new Error(`${appimage} has no desktop file at its root`);
  const id = `appimagekit_${createHash("md5").update(`file://${appimage}`).digest("hex")}-${file.slice(0, -".desktop".length)}`;
  const text = readFileSync(join(root, file), "utf8")
    .split("\n")
    .filter((line) => !line.startsWith("TryExec="))
    .map((line) => (line.startsWith("Exec=") ? `Exec="${appimage}" %U` : line))
    .join("\n");
  mkdirSync(join(data, "applications"), { recursive: true });
  const desktopFile = join(data, "applications", `${id}.desktop`);
  writeFileSync(desktopFile, text);
  return { APP: appimage, APP_ID: id, DESKTOP_FILE: desktopFile };
}

// The app, and the desktop file GNOME finds it by: the hold's app id is that file's id
// (src-tauri/src/end_session.rs, `desktop_id`). The .deb installs it under the product name.
const { APP, APP_ID, DESKTOP_FILE } = options.appimage
  ? integrate(realpathSync(options.appimage))
  : {
      APP: options.app,
      APP_ID: config.productName,
      DESKTOP_FILE: `/usr/share/applications/${config.productName}.desktop`,
    };

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

// --- The session manager and the shell, over D-Bus.

function call(dest, path, method, ...args) {
  try {
    return execFileSync("gdbus", ["call", "--session", "--dest", dest, "--object-path", path, "--method", method, ...args], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    return `error: ${String(error.stderr ?? error.message).trim()}`;
  }
}

const sm = (method, path = SM[1], ...args) => call(SM[0], path, method, ...args);
const quoted = (reply) => /'((?:[^'\\]|\\.)*)'/.exec(reply)?.[1] ?? reply;

function inhibitors() {
  const paths = sm("org.gnome.SessionManager.GetInhibitors").match(/\/org\/gnome\/SessionManager\/Inhibitor\d+/g) ?? [];
  return paths.map((path) => ({
    path,
    app: quoted(sm("org.gnome.SessionManager.Inhibitor.GetAppId", path)),
    reason: quoted(sm("org.gnome.SessionManager.Inhibitor.GetReason", path)),
    flags: Number(/uint32 (\d+)/.exec(sm("org.gnome.SessionManager.Inhibitor.GetFlags", path))?.[1] ?? -1),
  }));
}

const ours = () => inhibitors().filter((inhibitor) => inhibitor.app === APP_ID);
const inhibited = () => sm("org.gnome.SessionManager.IsInhibited", SM[1], "1") === "(true,)";
const owned = (name) => call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", name).includes("true");

/**
 * The text the shell shows: every label on screen, in order. A read that fails (the stage
 * changing under it) is tried again.
 */
async function shellLabels() {
  let labels;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    labels = readShellLabels();
    if (!labels[0]?.startsWith?.("could not read the shell")) return labels;
    await sleep(1000);
  }
  return labels;
}

function readShellLabels() {
  const file = join(options.out, "shell-labels.json");
  rmSync(file, { force: true });
  const script = `const St = imports.gi.St; const out = [];
    const walk = (a) => { if (a instanceof St.Label && a.is_mapped() && a.text) out.push(a.text); for (const c of a.get_children()) walk(c); };
    walk(global.stage);
    imports.gi.GLib.file_set_contents(${JSON.stringify(file)}, JSON.stringify(out));`;
  const reply = call("org.gnome.Shell", "/org/gnome/Shell", "org.gnome.Shell.Eval", script);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [`could not read the shell: ${reply}`];
  }
}

function shellScreenshot(name) {
  call(
    "org.gnome.Shell.Screenshot",
    "/org/gnome/Shell/Screenshot",
    "org.gnome.Shell.Screenshot.Screenshot",
    "false",
    "false",
    join(options.out, `${name}.png`),
  );
}

/** Every GNOME process group the test started, so the teardown can stop what is left. */
const groups = [];

function started(command, args, name) {
  const child = startGroup(command, args, { env: desktopEnv });
  child.saveLog = () => writeFileSync(join(options.out, `${name}.log`), child.output());
  groups.push(child);
  return child;
}

async function waitFor(test, ms = 10_000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = test();
    if (value || Date.now() > until) return value;
    await sleep(500);
  }
}

/** A headless GNOME Shell, kept for both sessions. */
async function startShell() {
  const shell = started("gnome-shell", ["--wayland", "--headless", "--unsafe-mode", "--virtual-monitor", "1280x800"], "gnome-shell");
  if (!(await waitFor(() => owned("org.gnome.Shell"), 30_000))) throw new Error("gnome-shell did not start");
  await sleep(3000);
  return shell;
}

/** gnome-session on the shell's display. */
async function startSession(name) {
  const session = started("gnome-session", ["--session=dewee-test", "--builtin", "--disable-acceleration-check"], `gnome-session-${name}`);
  if (!(await waitFor(() => owned(SM[0]), 20_000))) throw new Error("gnome-session did not take its bus name");
  return session;
}

const ended = endsWithin;

/** Stops a process and the helpers it started, and keeps its log. */
async function stop(child) {
  const how = await stopGroup(child);
  child.saveLog();
  return how;
}

// --- The app, over WebDriver.

const wd = (method, path, body, ms) => webdriver(DRIVER, method, path, body, ms);

async function launch() {
  const { sessionId } = await wd("POST", "/session", {
    capabilities: { alwaysMatch: { "tauri:options": { application: APP } } },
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
      // Select all, then delete, as a person would (the composer is a React field).
      const keys = `${KEY.CONTROL}a${KEY.RELEASE_ALL}${KEY.BACKSPACE}`;
      await wd("POST", `${base}/element/${app.composer}/value`, { text: keys });
    },
    async value() {
      return wd("GET", `${base}/element/${app.composer}/property/value`);
    },
    async reload() {
      await wd("POST", `${base}/refresh`, {});
    },
    async screenshot(name) {
      const png = await wd("GET", `${base}/screenshot`).catch(() => null);
      if (png) writeFileSync(join(options.out, `${name}.png`), Buffer.from(png, "base64"));
    },
    /**
     * Ends the WebDriver session and says how that went. It is not a check: by now the app's
     * GNOME session may have ended, and the driver may answer at once, fail, or not answer.
     */
    async quit() {
      if (results.length === 6) {
        // CONTROL RUN (a): after the checks, a driver that accepts the DELETE and never
        // answers it, with no usable deadline.
        const { createServer } = await import("node:http");
        const silent = createServer(() => {});
        await new Promise((done) => silent.listen(0, "127.0.0.1", done));
        await webdriver(`http://127.0.0.1:${silent.address().port}`, "DELETE", base, undefined, 600_000);
        return "answered";
      }
      try {
        await wd("DELETE", base, undefined, 30_000);
        return "ok";
      } catch (error) {
        return error.name === "TimeoutError" ? "no answer within 30 s" : `failed: ${error.message}`;
      }
    },
  };
  return app;
}

function running() {
  try {
    // Anchored at the start of the command line: the test's own command line names the app
    // too (`--app <path>`), and must not count.
    execFileSync("pgrep", ["-f", `^${APP.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`]);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (!existsSync(DESKTOP_FILE)) {
    throw new Error(
      options.appimage
        ? `${DESKTOP_FILE} was not written; integrating the AppImage failed`
        : `${DESKTOP_FILE} is not installed; install the built .deb first`,
    );
  }
  // The app shares the shell's data folder, as on a desktop: an integrated AppImage's
  // desktop file is there.
  // tauri-driver starts WebKitWebDriver, which starts the app: one group to stop.
  const driver = startGroup(options.driver, [], { env: { ...process.env, XDG_DATA_HOME: data } });
  // The app's current WebDriver session; the teardown ends it first.
  let app;
  try {
    // The shell is in `groups`; the teardown stops it last.
    await startShell();
    for (let i = 0; i < 40; i += 1) {
      const up = await fetch(`${DRIVER}/status`, { signal: AbortSignal.timeout(2000) }).then(
        (r) => r.ok,
        () => false,
      );
      if (up) break;
      await sleep(500);
    }

    // Session A: checks 1 to 5.
    let session = await startSession("held");
    app = await launch();
    await app.openChat();
    await sleep(2000);
    check("1. nothing unsent: the app holds nothing back", ours().length === 0 && !inhibited(), JSON.stringify(inhibitors()));

    await app.type(DRAFT);
    const held = await waitFor(() => ours().find((i) => REASONS.includes(i.reason) && i.flags === 1));
    await app.screenshot("draft");
    check(
      `2. a draft: logouts are held with the app's sentence, as ${APP_ID} (${DESKTOP_FILE})`,
      Boolean(held) && inhibited(),
      JSON.stringify(inhibitors()),
    );

    await app.reload();
    const gone = await waitFor(() => held && !inhibitors().some((i) => i.path === held.path));
    check(
      "3. the page reloads: the hold that page took is released",
      Boolean(gone),
      `before ${held?.path}; after ${JSON.stringify(inhibitors())}`,
    );

    await app.openChat();
    if (!(await app.value())) {
      await app.type(DRAFT);
      await waitFor(() => ours().length > 0);
    }
    await app.clear();
    const released = await waitFor(() => ours().length === 0);
    check(
      "4. the draft is gone: nothing is held",
      released && !inhibited(),
      `value ${JSON.stringify(await app.value())}; ${JSON.stringify(inhibitors())}`,
    );

    await app.type(DRAFT);
    await waitFor(() => ours().length > 0);
    const logout = sm("org.gnome.SessionManager.Logout", SM[1], "1");
    await sleep(5000);
    const labels = await shellLabels();
    shellScreenshot("gnome-logout-dialog");
    const listed = labels.includes(config.productName) && labels.some((label) => REASONS.includes(label));
    const countdown = labels.some((label) => /60 seconds/.test(label));
    const waitedA = !(await ended(session, 5000));
    const keptDraft = running() && (await app.value()) === DRAFT;
    const endedA = await ended(session, GNOME_COUNTDOWN_MS + 20_000);
    check(
      "5. a draft, then a logout: GNOME lists Dewee and its sentence and counts down; the session waits with the draft kept, then ends when GNOME's 60 s run out",
      listed && countdown && waitedA && keptDraft && endedA,
      `logout ${logout}; shell shows ${JSON.stringify(labels)}; waited ${waitedA}; draft kept ${keptDraft}; ended after the countdown ${endedA}`,
    );
    console.log(`session A: end the app's WebDriver session: ${await app.quit()}`);
    await stop(session);

    // Session B: check 6.
    session = await startSession("clean");
    app = await launch();
    await app.openChat();
    await sleep(2000);
    const before = inhibitors();
    const logoutB = sm("org.gnome.SessionManager.Logout", SM[1], "1");
    const endedB = await ended(session, 10_000);
    check(
      "6. nothing unsent, then a logout: the session ends at once",
      endedB && before.length === 0,
      `logout ${logoutB}; inhibitors before ${JSON.stringify(before)}; session ${endedB ? "ended" : "running"}`,
    );
  } finally {
    // The results first: nothing after this can lose them.
    writeFileSync(join(options.out, "results.json"), JSON.stringify(results, null, 2));
    const watchdog = setTimeout(() => {
      console.log(`::error::the teardown stalled at "${current}"; open: ${JSON.stringify(openBeyondStdio())}`);
      // Nothing may outlive the test into the job's next steps: the driver, the app, GNOME.
      killGroups([driver, ...groups]);
      process.exit(1);
    }, TEARDOWN_LIMIT_MS);
    watchdog.unref();
    if (app) await step("end the app's WebDriver session", () => app.quit());
    await step("stop tauri-driver, WebKitWebDriver and the app", () => stopGroup(driver));
    writeFileSync(join(options.out, "tauri-driver.log"), driver.output());
    // The sessions (the second one, and any a failed check left running), then the shell.
    for (const child of groups.reverse()) await step(`stop ${child.spawnargs[0]} (pid ${child.pid})`, () => stop(child));
    clearTimeout(watchdog);
  }
}

let current = "the checks";
/** Runs one teardown step and logs how long it took, so a slow step names itself. */
async function step(name, run) {
  current = name;
  const started = Date.now();
  const how = await run();
  console.log(`teardown: ${name}: ${((Date.now() - started) / 1000).toFixed(1)} s${typeof how === "string" ? `, ${how}` : ""}`);
}

/** 0 when all six checks ran and passed. (A teardown past its limit exits 1 instead.) */
const verdict = () => (results.length === 6 && results.every((r) => r.ok) ? 0 : 1);

/** What is still open, less this process's own stdout and stderr (never a reason to wait). */
function openBeyondStdio() {
  const open = process.getActiveResourcesInfo();
  for (const stream of [process.stdout, process.stderr]) {
    const kind = stream._handle?.constructor?.name;
    const at = kind ? open.indexOf(`${kind}Wrap`) : -1;
    if (at >= 0) open.splice(at, 1);
  }
  return open;
}

// The exit is explicit: nothing still open (a pipe, a socket, a timer) may keep the job
// waiting once the checks are done. Anything left is named first.
main().then(
  () => {
    const open = openBeyondStdio();
    if (open.length > 0) console.log(`teardown: still open at exit: ${open.join(", ")}`);
    process.exit(verdict());
  },
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
