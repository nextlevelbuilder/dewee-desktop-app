// File-drop test for Dewee Desktop in its real WebView2 (Windows).
//
// The main window turns off Tauri's native drop handling (`dragDropEnabled: false`) so a
// file dropped on the composer reaches the page. WebView2 then keeps its default for a
// drop the page does not cancel: it opens the file as the page (`file:///…`), replacing
// the app and everything unsent. Two guards stop that, and this test checks both:
//
//   1. A file dragged and dropped outside any drop zone (the window's middle, its left edge
//      and its top), with attachments off as in the demo build, reaches the page as a file
//      drag and is cancelled there: every `dragover` is default-prevented (shown as not
//      droppable, so no drop follows; a `drop` that does arrive must be cancelled too),
//      which is what stops WebView2 opening the file. The app stays loaded: the same
//      document, still at the app's origin. Drops are sent through the DevTools protocol with a
//      file from disk (`Input.dispatchDragEvent`).
//   2. A top-level navigation the page starts to a `file:` URL, an `https:` page or a
//      `data:` URL is refused, and the app stays loaded (the native navigation guard).
//
// A drop injected through the DevTools protocol does not make WebView2 open the file even
// when the page leaves it uncancelled, so check 1 asserts the cancellation itself; the
// navigation a real drag from Explorer causes is covered by check 2's guard as well.
//
// Launches the same debug demo build as the escape test (built with the loopback DevTools
// port from `../desktop-escape/debug-port-config.mjs`), with a throwaway WebView2 profile.
//
// Usage:  node run.mjs [--app <path to dewee-desktop.exe>] [--port 9333] [--out <dir>]
// Exits 0 when every check passes, 1 when one fails, 2 when the run cannot start.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    app: { type: "string", default: resolve(here, "../../../apps/desktop/src-tauri/target/debug/dewee-desktop.exe") },
    port: { type: "string", default: "9333" },
    out: { type: "string", default: resolve(here, "out") },
  },
});

const HOST_ORIGIN = "http://tauri.localhost";
const PORT = Number(options.port);
const STARTUP_TIMEOUT = 180_000;
// How long a navigation the page did not stop would take to replace it.
const SETTLE_MS = 2500;

if (process.platform !== "win32") {
  console.error("The file-drop test drives WebView2 and runs on Windows only.");
  process.exit(2);
}
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  console.error(`--port must be between 1024 and 65535, not ${options.port}.`);
  process.exit(2);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
}

function isRunning(image) {
  const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/NH", "/FO", "CSV"], { encoding: "utf8" });
  return out.toLowerCase().includes(`"${image.toLowerCase()}"`);
}

async function debugPortAnswers() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

const profile = mkdtempSync(join(tmpdir(), "dewee-file-drop-"));
const dropped = join(profile, "dropped-note.txt");
let app;
let browser;

/** Starts the app on the test profile and returns its main page. */
async function launch() {
  if (await debugPortAnswers()) throw new Error(`Something already answers on debug port ${PORT}.`);
  const appLog = openSync(join(options.out, "app.log"), "w");
  app = spawn(options.app, [], {
    stdio: ["ignore", appLog, appLog],
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile },
  });
  const started = Date.now();
  let up = false;
  while (!up && Date.now() - started < STARTUP_TIMEOUT) {
    if (app.exitCode !== null) break;
    up = await debugPortAnswers();
    if (!up) await sleep(500);
  }
  if (!up) throw new Error(`The app did not open its debug port within ${STARTUP_TIMEOUT / 1000} s.`);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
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
  // The shell is up once its Settings link renders (in either language the runner may pick).
  await page
    .getByRole("link", { name: /^(Settings|Cài đặt)$/ })
    .first()
    .waitFor({ timeout: 60_000 });
  return page;
}

/**
 * Whether the page is still the document the test marked: a navigation, even one back to
 * the app, would replace it and lose the mark.
 */
async function stillTheApp(page) {
  try {
    const mark = await page.evaluate(() => window.__fileDropMark ?? null);
    return { url: page.url(), mark };
  } catch (error) {
    return { url: page.url(), mark: null, error: error instanceof Error ? error.message : String(error) };
  }
}

async function main() {
  mkdirSync(options.out, { recursive: true });
  if (isRunning("dewee-desktop.exe") || isRunning("Dewee.exe")) {
    throw new Error("A Dewee app is already running and would take over this launch. Quit it first.");
  }
  writeFileSync(dropped, "A note dropped on the window.\n");
  const page = await launch();
  const cdp = await page.context().newCDPSession(page);
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));

  // 1. Real file drops outside any drop zone.
  const spots = [
    ["the middle", Math.round(size.width / 2), Math.round(size.height / 2)],
    ["the left edge", 24, Math.round(size.height / 2)],
    ["the top", Math.round(size.width / 2), 12],
  ];
  // Listeners on the window, added after the app's own, see each event once every handler
  // (the page's guard included) has run.
  await page.evaluate(() => {
    window.__fileDrops = [];
    for (const type of ["dragover", "drop"]) {
      window.addEventListener(type, (event) => {
        window.__fileDrops.push({
          type,
          files: [...(event.dataTransfer?.types ?? [])].includes("Files"),
          cancelled: event.defaultPrevented,
        });
      });
    }
  });
  for (const [where, x, y] of spots) {
    await page.evaluate((spot) => {
      window.__fileDropMark = spot;
      window.__fileDrops.length = 0;
    }, where);
    const data = { items: [], files: [dropped], dragOperationsMask: 1 | 2 | 16 };
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await cdp.send("Input.dispatchDragEvent", { type, x, y, data });
    }
    await sleep(SETTLE_MS);
    const seen = await stillTheApp(page);
    const events = await page.evaluate(() => window.__fileDrops ?? []).catch(() => []);
    const drop = events.find((e) => e.type === "drop");
    const over = events.filter((e) => e.type === "dragover");
    check(
      `1. a file dropped on ${where} is cancelled by the page and leaves the app loaded`,
      seen.url.startsWith(HOST_ORIGIN) &&
        seen.mark === where &&
        over.length > 0 &&
        over.every((e) => e.files && e.cancelled) &&
        (drop === undefined || drop.cancelled),
      JSON.stringify({ ...seen, events }),
    );
  }
  await page.screenshot({ path: join(options.out, "after-drops.png") }).catch(() => {});

  // 2. The native guard alone: top-level navigations away from the app are refused.
  const away = [pathToFileURL(dropped).href, "https://example.com/", "data:text/html,<p>away</p>"];
  for (const target of away) {
    await page.evaluate((to) => {
      window.__fileDropMark = to;
      location.href = to;
    }, target);
    await sleep(SETTLE_MS);
    const seen = await stillTheApp(page);
    check(
      `2. a navigation to ${target.split(":")[0]}: is refused`,
      seen.url.startsWith(HOST_ORIGIN) && seen.mark === target,
      JSON.stringify(seen),
    );
    // Back to the app, so a failure does not decide the next check.
    if (!seen.url.startsWith(HOST_ORIGIN)) await page.goto(`${HOST_ORIGIN}/`, { waitUntil: "load" }).catch(() => {});
  }
}

let status = 0;
try {
  await main();
  status = results.every((r) => r.pass) ? 0 : 1;
} catch (error) {
  console.error(`The file-drop test could not run: ${error instanceof Error ? error.message : error}`);
  status = 2;
} finally {
  await browser?.close().catch(() => {});
  if (app && app.exitCode === null) {
    try {
      execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // Already gone.
    }
  }
  writeFileSync(join(options.out, "results.json"), JSON.stringify({ results, status }, null, 2));
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (error) {
    console.warn(`Could not remove the WebView2 profile ${profile}: ${error instanceof Error ? error.message : error}`);
  }
}
process.exit(status);
