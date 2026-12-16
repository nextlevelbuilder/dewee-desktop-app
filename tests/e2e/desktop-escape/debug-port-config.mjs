// Prints a Tauri config overlay for the escape test's own build: the app's main window,
// unchanged, plus a loopback DevTools port in its WebView2 arguments, and the test build's
// own identity, so both windows' WebView2 data folders are throwaway folders that hold
// nothing of an installed Dewee (run.mjs removes them before and after a run). The
// mini-app view window's port is compiled in from DEWEE_APP_VIEW_DEBUG_PORT instead
// (src-tauri/src/app_view_window.rs, debug builds only): that window builds its own
// WebView2 arguments, and a WEBVIEW2_* variable would replace them.
//
// Some WebView2 runtimes ignore WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS when the app passes
// its own arguments, as Tauri always does; the hosted Windows runner's does. Building the
// port into this test build reaches the same WebView2 on every runtime. The overlay is
// passed only to `tauri build --config` in the escape workflow, never to a shipped build.
//
// Usage: node debug-port-config.mjs [port] > overlay.json

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2] ?? "9333");
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  console.error(`The port must be between 1024 and 65535, not ${process.argv[2]}.`);
  process.exit(2);
}

const config = JSON.parse(readFileSync(resolve(here, "../../../apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
const windows = config.app?.windows;
if (!Array.isArray(windows) || windows.length !== 1 || windows[0].label !== "main") {
  console.error("Expected exactly one window, labelled main, in tauri.conf.json.");
  process.exit(2);
}
if (windows[0].additionalBrowserArgs !== undefined) {
  console.error("The main window already sets additionalBrowserArgs; merge them here before testing.");
  process.exit(2);
}

// Setting the arguments replaces wry's defaults, so they are restated first.
const defaults = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
// Must match TEST_IDENTIFIER in run.mjs.
const identifier = "sh.dewee.desktop.escape-test";
const overlay = {
  identifier,
  app: {
    windows: [{ ...windows[0], additionalBrowserArgs: `${defaults} --remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` }],
  },
};
process.stdout.write(`${JSON.stringify(overlay, null, 2)}\n`);
