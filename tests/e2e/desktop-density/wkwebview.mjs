// Density in the desktop app's WKWebView (macOS): the same five checks as `run.mjs`
// (WebView2) and `webkit.mjs` (WebKitGTK).
//
// macOS has no WebDriver for an app's WKWebView, so the app is driven the way the quit-guard
// test drives it: through accessibility (System Events, `apps/desktop/e2e/ax.applescript`),
// with real clicks and key presses. The page is read from the test's own build, which loads a
// probe meant only to read the page first in <head> (`density-probe.js`, prepared by
// `wkwebview-build.mjs`, which runs the static guard in `probe-guard.mjs` on it); the probe
// reports the root's density, tokens and media through the accessibility tree.
//
//   1. A new device starts Comfortable: the control says so (its accessibility value), and
//      the spacing tokens are the Comfortable ones.
//   2. An arrow key on the radio group switches to Compact, and the document and its tokens
//      follow, while the page sees reduced motion and the dark theme (macOS's own settings,
//      set before launch) and paints the dark `--paper`.
//   3. Compact is kept across a relaunch (quit with Cmd+Q, so the WebView saves its storage).
//   4. On that relaunch, the kept density is on the document root when <body> is inserted, in
//      the first frame that has a body and at DOMContentLoaded: the probe's observers are
//      attached before the app's start-up script runs.
//   5. Back to Comfortable, with the keyboard again, restores the Comfortable tokens.
//
// Usage: node wkwebview.mjs --app <path to Dewee.app> [--out <dir>]
// It turns on macOS's dark mode and reduce motion and starts the app with no data (bundle id
// sh.dewee.desktop, the same as an installed Dewee), so it runs only on a GitHub Actions runner
// or with DEWEE_E2E_OWN_MACHINE=1 (run-mode.mjs). On the runner the app's data folders are
// deleted. With DEWEE_E2E_OWN_MACHINE=1, even where CI is set, the two settings are saved and
// the data folders moved aside first, and both are put back when the run ends, after the app
// and every process still using its data have exited. The shell must be allowed to use
// accessibility.
// Exits 0 when every check passes, 1 when one fails, 2 when the run cannot start or does not
// finish within its time (results.json and the accessibility dump are written either way).

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runMode } from "./run-mode.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    app: { type: "string", default: resolve(here, "../../../apps/desktop/src-tauri/target/debug/bundle/macos/Dewee.app") },
    out: { type: "string", default: resolve(here, "out-wkwebview") },
  },
});

// packages/ui/src/tokens.css: the row padding token in each density.
const ROW_Y = { comfortable: "8px", compact: "5px" };
// packages/app-core/src/screens/settings/messages.ts and the shell's rail; the app is started
// in English.
const COMFORTABLE = "=Comfortable";
const COMPACT = "=Compact";
const SETTINGS_LINK = "=Settings";
const CHAT_LINK = "=Chat";
const PROBE = "DEWEE_DENSITY_PROBE ";
const AX = resolve(here, "../../../apps/desktop/e2e/ax.applescript");
// One accessibility call walks the window's whole tree, which takes about 10 to 20 s on the
// hosted runner; a call still running after this long is killed and reads as missing.
const AX_TIMEOUT = 60_000;
// The whole run ends here, below the workflow step's 20 minutes, with its evidence written.
const WATCHDOG = 15 * 60_000;
// On a machine of its own, what the run changes is put back afterwards; on the runner it is not
// needed.
const MODE = runMode(process.env);
const OWN_MACHINE = MODE === "own-machine";
// How long the end of the run waits for the app and WebKit's helpers to exit, and then for each
// saved folder to go back.
const SETTLE = 20_000;
const stopAt = Date.now() + WATCHDOG;
let finished = false;

if (process.platform !== "darwin") {
  console.error("This density test drives WKWebView and runs on macOS only (run.mjs and webkit.mjs cover the others).");
  process.exit(2);
}
// The run changes this Mac's settings and deletes the app's data, so it only goes ahead
// where that is expected. Refused here, before anything is changed.
if (MODE === null) {
  console.error(
    "This test turns on macOS's dark mode and reduce motion and clears Dewee's data while it runs. " +
      "Set DEWEE_E2E_OWN_MACHINE=1 to run it here: it puts both settings and the data back afterwards.",
  );
  process.exit(2);
}

const plist = (key) =>
  execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, join(options.app, "Contents", "Info.plist")], {
    encoding: "utf8",
  }).trim();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// The end of the run is synchronous (it also runs from the watchdog), so it waits this way.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const results = [];
const writeResults = (status, reason) =>
  writeFileSync(join(options.out, "results.json"), JSON.stringify({ results, status, ...(reason ? { reason } : {}) }, null, 2));
function check(name, pass, detail = "") {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  // Kept after every check, so a run cut short still says what it saw.
  writeResults(null, "running");
  if (!pass) {
    shot(`fail-${results.length}`);
    dump(`fail-${results.length}`);
  }
}
const log = (line) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
const run = (command, args) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: AX_TIMEOUT,
    killSignal: "SIGKILL",
  }).trim();
const ax = (...args) => {
  // The checks run one synchronous call after another, so a timer alone could fire several
  // calls late; each call checks the watchdog first.
  if (!finished && Date.now() > stopAt) stopRun();
  try {
    return run("osascript", [AX, ...args.map(String)]);
  } catch (error) {
    if (error.signal === "SIGKILL") return `<timeout after ${AX_TIMEOUT / 1000} s: ${args[0]}>`;
    return `<error: ${String(error.stderr ?? error.message).trim()}>`;
  }
};
const osa = (script) => run("osascript", ["-e", script]);

let app;
let exe;
let shots = 0;
function shot(name) {
  shots += 1;
  try {
    execFileSync("screencapture", ["-x", join(options.out, `${String(shots).padStart(2, "0")}-${name}.png`)]);
  } catch (error) {
    log(`screenshot ${name} failed: ${error.message}`);
  }
}
function dump(name) {
  if (app) writeFileSync(join(options.out, `ax-${name}.txt`), ax("dump", app.pid));
}

/** The probe's latest readings, or null while it cannot be read. */
function probe() {
  const label = ax("label", app.pid, "*", PROBE.trim());
  const at = label.indexOf(PROBE);
  if (at < 0) return null;
  try {
    return JSON.parse(label.slice(at + PROBE.length));
  } catch {
    return null;
  }
}
/** Reads until ready or until the deadline passes (wall-clock; a read itself can take 20 s). */
async function until(read, ready, ms) {
  const deadline = Date.now() + ms;
  let seen = read();
  while (!ready(seen) && Date.now() < deadline) {
    await sleep(250);
    seen = read();
  }
  return seen;
}

async function launch(name) {
  const appLog = openSync(join(options.out, `app-${name}.log`), "a");
  app = spawn(exe, ["-AppleLanguages", "(en-US)"], { stdio: ["ignore", appLog, appLog] });
  app.exited = new Promise((done) => app.once("exit", (code, signal) => done({ code, signal })));
  log(`[${name}] launched pid ${app.pid}`);
  const window = await until(
    () => ax("windows", app.pid),
    (n) => n === "1",
    60_000,
  );
  if (window !== "1") throw new Error(`[${name}] no window after 60 s (${window})`);
  log(`[${name}] frontmost: ${ax("front", app.pid)}`);
  const chat = await until(
    () => ax("count", app.pid, "AXLink", CHAT_LINK),
    (n) => Number(n) >= 1,
    120_000,
  );
  if (!(Number(chat) >= 1)) {
    dump(`launch-${name}`);
    throw new Error(`[${name}] the Chat link never appeared in the accessibility tree (${chat})`);
  }
  const seen = await until(probe, (p) => p?.launch?.firstFrame !== undefined, 90_000);
  if (!seen) {
    dump(`probe-${name}`);
    throw new Error(`[${name}] the probe cannot be read through accessibility`);
  }
  return seen;
}

async function quit(name) {
  const sent = ax("keys", app.pid, "cmd-q");
  const ended = await Promise.race([app.exited, sleep(15_000).then(() => null)]);
  if (!ended) {
    shot(`quit-${name}`);
    dump(`quit-${name}`);
    app.kill();
    throw new Error(`[${name}] Cmd+Q (${sent}) did not end the app within 15 s`);
  }
  log(`[${name}] quit: ${sent}; ended with ${JSON.stringify(ended)}`);
  app = undefined;
}

async function openSettings() {
  log(`Settings: ${ax("press", app.pid, "AXLink", SETTINGS_LINK)}`);
  const radios = await until(
    () => ax("count", app.pid, "AXRadioButton", COMFORTABLE),
    (n) => Number(n) >= 1,
    90_000,
  );
  if (!(Number(radios) >= 1)) {
    shot("settings");
    dump("settings");
    throw new Error(`the Comfortable option never appeared in Settings (${radios})`);
  }
}
// The control's own state, from accessibility rather than the probe.
const checked = (name) => ax("value", app.pid, "AXRadioButton", name) === "1";

/** Focuses a density option and presses an arrow key; waits until the density changes. */
async function arrow(from, key) {
  const before = probe()?.density;
  const focus = ax("focus", app.pid, "AXRadioButton", from);
  const focused = probe()?.focused;
  const sent = ax("keys", app.pid, key);
  const after = await until(probe, (p) => p && p.density !== before, 60_000);
  return { focus, focused, sent, after };
}

// What the run changed on this Mac, to put back on a machine of its own.
const restore = { darkMode: undefined, reduceMotion: undefined, data: [] };
// The app's data folders, once known.
let dataFolders = [];
const DARK_MODE = 'tell application "System Events" to tell appearance preferences to';
const readReduceMotion = () => {
  try {
    return run("defaults", ["read", "com.apple.universalaccess", "reduceMotion"]);
  } catch {
    return "absent";
  }
};

// macOS's own settings for check 2, set before the app starts so the WebView starts with them.
function preferDarkAndReducedMotion() {
  const seen = {};
  if (OWN_MACHINE) {
    restore.darkMode = osa(`${DARK_MODE} get dark mode`);
    restore.reduceMotion = readReduceMotion();
    seen.before = { darkMode: restore.darkMode, reduceMotion: restore.reduceMotion };
  }
  try {
    osa(`${DARK_MODE} set dark mode to true`);
    seen.darkMode = osa(`${DARK_MODE} get dark mode`);
  } catch (error) {
    seen.darkMode = `not set: ${String(error.stderr ?? error.message).trim()}`;
  }
  try {
    run("defaults", ["write", "com.apple.universalaccess", "reduceMotion", "-bool", "true"]);
    seen.reduceMotion = readReduceMotion();
  } catch (error) {
    seen.reduceMotion = `not set: ${String(error.stderr ?? error.message).trim()}`;
  }
  return seen;
}

// A new device. On CI the app's data folders are deleted; on a machine of its own they are
// moved aside and moved back afterwards.
function newDevice(bundleId) {
  const library = join(homedir(), "Library");
  const data = ["WebKit", "Application Support", "Caches", "HTTPStorages", "Saved Application State"].map((folder) =>
    join(library, folder, folder === "Saved Application State" ? `${bundleId}.savedState` : bundleId),
  );
  dataFolders = data;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (const folder of data) {
    if (!existsSync(folder)) continue;
    if (OWN_MACHINE) {
      const backup = `${folder}.dewee-e2e-backup-${stamp}`;
      renameSync(folder, backup);
      restore.data.push({ folder, backup });
    } else {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  const remaining = data.filter((folder) => existsSync(folder));
  if (remaining.length > 0) throw new Error(`could not clear the app's data: ${remaining.join(", ")}`);
  if (OWN_MACHINE) restore.created = data;
}

// The processes that could still write the app's data: this build's own executable, and any
// process with a file open in the data folders (WebKit's helpers, which macOS starts outside
// the app's process tree).
function dataWriters() {
  const pids = new Set();
  const list = (command, args) => {
    try {
      return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, killSignal: "SIGKILL" });
    } catch (error) {
      // pgrep and lsof exit 1 when nothing matches; what they printed is still the answer.
      return String(error.stdout ?? "");
    }
  };
  if (exe) for (const pid of list("pgrep", ["-f", exe]).split(/\s+/)) pids.add(pid);
  for (const folder of dataFolders.filter((path) => existsSync(path))) {
    for (const pid of list("lsof", ["-t", "+D", folder]).split(/\s+/)) pids.add(pid);
  }
  return [...pids].map(Number).filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

// Stops the app and every process still using its data, and waits (up to SETTLE) for them to
// exit. Returns the ones still running.
function stopApp() {
  if (app) app.kill("SIGKILL");
  const deadline = Date.now() + SETTLE;
  let left = dataWriters();
  while (left.length > 0 && Date.now() < deadline) {
    for (const pid of left) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    pause(500);
    left = dataWriters();
  }
  if (left.length > 0) console.error(`Still running after ${SETTLE / 1000} s, using the app's data: ${left.join(", ")}`);
  else log("the app and every process using its data have exited");
  return left;
}

// Tries a step until it works or SETTLE passes: a helper that was just stopped can still be
// closing a file in the folder.
function retry(step) {
  const deadline = Date.now() + SETTLE;
  for (;;) {
    try {
      return step();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      pause(500);
    }
  }
}

// Puts back what the run changed (a machine of its own only). Each step on its own, so one
// failure does not leave the rest.
function putBack() {
  const failed = [];
  const attempt = (what, step) => {
    try {
      step();
    } catch (error) {
      failed.push(`${what}: ${error.message}`);
    }
  };
  if (restore.darkMode !== undefined) attempt("dark mode", () => osa(`${DARK_MODE} set dark mode to ${restore.darkMode}`));
  if (restore.reduceMotion !== undefined) {
    attempt("reduce motion", () =>
      restore.reduceMotion === "absent"
        ? run("defaults", ["delete", "com.apple.universalaccess", "reduceMotion"])
        : run("defaults", ["write", "com.apple.universalaccess", "reduceMotion", "-bool", restore.reduceMotion === "1" ? "true" : "false"]),
    );
  }
  // The run's own data goes; the saved data comes back where it was.
  // A saved folder that cannot go back stays where it is, and its path is printed.
  for (const folder of restore.created ?? []) {
    attempt(`remove ${folder}`, () =>
      retry(() => {
        rmSync(folder, { recursive: true, force: true });
        if (existsSync(folder)) throw new Error("it is still there");
      }),
    );
  }
  for (const { folder, backup } of restore.data) {
    attempt(`restore ${folder} (the saved data is kept at ${backup})`, () => retry(() => renameSync(backup, folder)));
  }
  if (failed.length > 0) console.error(`Could not put everything back: ${failed.join("; ")}`);
  else if (OWN_MACHINE) log("put back this Mac's appearance, reduce-motion setting and Dewee data");
}

async function main() {
  mkdirSync(options.out, { recursive: true });
  const trusted = ax("trusted");
  if (trusted !== "true") throw new Error(`this shell may not use accessibility (${trusted})`);
  const bundleId = plist("CFBundleIdentifier");
  exe = join(options.app, "Contents", "MacOS", plist("CFBundleExecutable"));
  if (!existsSync(exe)) throw new Error(`no app executable in ${options.app}`);
  // Any app with this bundle id, the test build or an installed Dewee, would take over the
  // launch (single instance).
  const running = osa(`tell application "System Events" to count (processes whose bundle identifier is "${bundleId}")`);
  if (running !== "0") throw new Error(`an app with the bundle id ${bundleId} is already running (${running}). Quit it first.`);

  newDevice(bundleId);
  const settings = preferDarkAndReducedMotion();
  writeFileSync(join(options.out, "macos-settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
  log(`macOS settings: ${JSON.stringify(settings)}`);

  // 1. A new device.
  let seen = await launch("first");
  await openSettings();
  seen = probe();
  check(
    "1. a new device starts Comfortable",
    checked(COMFORTABLE) && !checked(COMPACT) && seen?.density === "comfortable" && seen?.rowY === ROW_Y.comfortable,
    JSON.stringify({ density: seen?.density, rowY: seen?.rowY }),
  );

  // 2. The keyboard switches to Compact, with reduced motion and in the dark theme.
  const right = await arrow(COMFORTABLE, "right");
  seen = right.after;
  shot("compact");
  check(
    "2. the arrow key switches to Compact, and the tokens follow (reduced motion, dark)",
    checked(COMPACT) &&
      seen?.density === "compact" &&
      seen?.rowY === ROW_Y.compact &&
      seen?.theme === "dark" &&
      typeof seen?.paperLightness === "number" &&
      seen.paperLightness < 0.2 &&
      seen?.reducedMotion === true,
    `${JSON.stringify({ density: seen?.density, rowY: seen?.rowY, theme: seen?.theme, paper: seen?.paper, paperLightness: seen?.paperLightness, reducedMotion: seen?.reducedMotion, darkScheme: seen?.darkScheme })}; focus ${right.focus} (${right.focused}), key ${right.sent}; macOS ${JSON.stringify(settings)}`,
  );
  await quit("first");

  // 3 and 4. A relaunch on the same device.
  seen = await launch("relaunch");
  const atLaunch = { density: seen.density, rowY: seen.rowY };
  const kept = seen.launch;
  await openSettings();
  check(
    "3. Compact is kept across a relaunch",
    atLaunch.density === "compact" && atLaunch.rowY === ROW_Y.compact && checked(COMPACT),
    JSON.stringify(atLaunch),
  );
  check(
    "4. the kept density is on the root at <body>, in the first frame and at DOMContentLoaded",
    kept?.body === "compact" && kept?.firstFrame === "compact" && kept?.domContentLoaded === "compact",
    JSON.stringify(kept),
  );

  // 5. Back to Comfortable, with the keyboard again.
  const back = await arrow(COMPACT, "left");
  seen = back.after;
  check(
    "5. Comfortable restores its tokens",
    checked(COMFORTABLE) && seen?.density === "comfortable" && seen?.rowY === ROW_Y.comfortable,
    `${JSON.stringify({ density: seen?.density, rowY: seen?.rowY })}; focus ${back.focus} (${back.focused}), key ${back.sent}`,
  );
  await quit("last");
}

// The one way the run ends, from the checks or from the watchdog: evidence, the app stopped,
// this Mac put back, results written.
function finish(status, reason) {
  if (finished) return;
  finished = true;
  if (app) {
    shot("end");
    dump("end");
  }
  // Nothing may still be writing the app's data when it is put back.
  const left = stopApp();
  if (left.length > 0 && OWN_MACHINE) {
    console.error("Dewee's saved data is left where it was moved, as processes still use the app's data folders.");
    for (const { backup } of restore.data) console.error(`  kept: ${backup}`);
    restore.data = [];
    restore.created = [];
  }
  putBack();
  writeResults(status, reason);
  process.exit(status);
}

// Stops a run that is stuck, at most one accessibility call (AX_TIMEOUT) after its time: from
// the timer while the run waits, or from the next accessibility call.
function stopRun() {
  console.error(`The density test did not finish within ${WATCHDOG / 60_000} minutes; stopping with what it saw.`);
  finish(2, `watchdog after ${WATCHDOG / 60_000} minutes`);
}
setTimeout(stopRun, WATCHDOG).unref();

try {
  mkdirSync(options.out, { recursive: true });
  await main();
  finish(results.length === 5 && results.every((r) => r.pass) ? 0 : 1);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`The density test could not run: ${message}`);
  finish(2, message);
}
