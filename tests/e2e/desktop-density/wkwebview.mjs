// Density in the desktop app's WKWebView (macOS): the same five checks as `run.mjs`
// (WebView2) and `webkit.mjs` (WebKitGTK).
//
// macOS has no WebDriver for an app's WKWebView, so the app is driven the way the quit-guard
// test drives it: through accessibility (System Events, `apps/desktop/e2e/ax.applescript`),
// with real clicks and key presses. The page is read from the test's own build, which loads a
// read-only probe first in <head> (`density-probe.js`, prepared by `wkwebview-build.mjs`); the
// probe reports the root's density, tokens and media through the accessibility tree.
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
// It changes macOS's appearance and reduce-motion settings and deletes the app's data
// folders, so it runs only on CI or with DEWEE_E2E_OWN_MACHINE=1. The shell must be allowed
// to use accessibility. Exits 0 when every check passes, 1 when one fails, 2 when the run
// cannot start.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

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

if (process.platform !== "darwin") {
  console.error("This density test drives WKWebView and runs on macOS only (run.mjs and webkit.mjs cover the others).");
  process.exit(2);
}
// The run changes this Mac's settings and deletes the app's data, so it only goes ahead
// where that is expected. Refused here, before anything is changed.
if (!process.env.CI && process.env.DEWEE_E2E_OWN_MACHINE !== "1") {
  console.error(
    "This test changes macOS's appearance and reduce-motion settings and deletes Dewee's data " +
      "folders. Run it on a machine set aside for it with DEWEE_E2E_OWN_MACHINE=1, as CI does.",
  );
  process.exit(2);
}

const plist = (key) =>
  execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, join(options.app, "Contents", "Info.plist")], {
    encoding: "utf8",
  }).trim();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!pass) {
    shot(`fail-${results.length}`);
    dump(`fail-${results.length}`);
  }
}
const log = (line) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
const ax = (...args) => {
  try {
    return execFileSync("osascript", [AX, ...args.map(String)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    return `<error: ${String(error.stderr ?? error.message).trim()}>`;
  }
};
const osa = (script) => execFileSync("osascript", ["-e", script], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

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
async function until(read, ready, ms) {
  let seen = read();
  for (let waited = 0; waited < ms && !ready(seen); waited += 250) {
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
    45_000,
  );
  if (!(Number(chat) >= 1)) {
    dump(`launch-${name}`);
    throw new Error(`[${name}] the Chat link never appeared in the accessibility tree`);
  }
  const seen = await until(probe, (p) => p?.launch?.firstFrame !== undefined, 15_000);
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
    30_000,
  );
  if (!(Number(radios) >= 1)) {
    dump("settings");
    throw new Error("the Comfortable option never appeared in Settings");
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
  const after = await until(probe, (p) => p && p.density !== before, 5_000);
  return { focus, focused, sent, after };
}

// macOS's own settings for check 2, set before the app starts so the WebView starts with them.
function preferDarkAndReducedMotion() {
  const seen = {};
  try {
    osa('tell application "System Events" to tell appearance preferences to set dark mode to true');
    seen.darkMode = osa('tell application "System Events" to tell appearance preferences to get dark mode');
  } catch (error) {
    seen.darkMode = `not set: ${String(error.stderr ?? error.message).trim()}`;
  }
  try {
    execFileSync("defaults", ["write", "com.apple.universalaccess", "reduceMotion", "-bool", "true"], { stdio: "pipe" });
    seen.reduceMotion = execFileSync("defaults", ["read", "com.apple.universalaccess", "reduceMotion"], {
      encoding: "utf8",
    }).trim();
  } catch (error) {
    seen.reduceMotion = `not set: ${String(error.stderr ?? error.message).trim()}`;
  }
  return seen;
}

async function main() {
  mkdirSync(options.out, { recursive: true });
  const trusted = ax("trusted");
  if (trusted !== "true") throw new Error(`this shell may not use accessibility (${trusted})`);
  const bundleId = plist("CFBundleIdentifier");
  exe = join(options.app, "Contents", "MacOS", plist("CFBundleExecutable"));
  if (!existsSync(exe)) throw new Error(`no app executable in ${options.app}`);
  try {
    execFileSync("pgrep", ["-f", exe]);
    throw new Error("Dewee is already running and would take over this launch. Quit it first.");
  } catch (error) {
    if (error.status !== 1) throw error;
  }

  // A new device: none of the app's data folders.
  const library = join(homedir(), "Library");
  const data = ["WebKit", "Application Support", "Caches", "HTTPStorages", "Saved Application State"].map((folder) =>
    join(library, folder, folder === "Saved Application State" ? `${bundleId}.savedState` : bundleId),
  );
  for (const folder of data) rmSync(folder, { recursive: true, force: true });
  const remaining = data.filter((folder) => existsSync(folder));
  if (remaining.length > 0) throw new Error(`could not remove the app's data: ${remaining.join(", ")}`);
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

let status = 0;
try {
  await main();
  status = results.length === 5 && results.every((r) => r.pass) ? 0 : 1;
} catch (error) {
  console.error(`The density test could not run: ${error instanceof Error ? error.message : error}`);
  status = 2;
} finally {
  if (app) {
    shot("end");
    dump("end");
    app.kill();
  }
  writeFileSync(join(options.out, "results.json"), JSON.stringify({ results, status }, null, 2));
}
process.exit(status);
