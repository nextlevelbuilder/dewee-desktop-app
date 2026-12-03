// Density test for Dewee Desktop in its real WebView2 (Windows).
//
// Launches the same debug demo build as the escape test (built with the loopback DevTools
// port from `../desktop-escape/debug-port-config.mjs`), with a throwaway WebView2 profile,
// attaches Playwright over CDP and checks Settings, Appearance, Density:
//
//   1. A new device starts Comfortable: the control says so, and the spacing tokens are
//      the Comfortable ones.
//   2. The keyboard switches to Compact (arrow key on the radio group): the document and
//      its spacing tokens follow, with reduced motion and with the dark theme too.
//   3. Compact is kept on the device across a relaunch of the app (same profile).
//   4. The kept density is on the document root before anything is painted: when the
//      parser inserts <body>, in the first animation frame (which runs before the first
//      paint), and at DOMContentLoaded (the start-up script from `early-preferences.ts`).
//   5. Back to Comfortable restores the Comfortable tokens.
//
// Usage:  node run.mjs [--app <path to dewee-desktop.exe>] [--port 9333] [--out <dir>]
// Exits 0 when every check passes, 1 when one fails, 2 when the run cannot start.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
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
    out: { type: "string", default: resolve(here, "out") },
  },
});

const HOST_ORIGIN = "http://tauri.localhost";
const PORT = Number(options.port);
const STARTUP_TIMEOUT = 180_000;
// packages/ui/src/tokens.css: the row padding token in each density.
const ROW_Y = { comfortable: "8px", compact: "5px" };
// packages/app-core/src/screens/settings/messages.ts, in either language the runner may pick.
const SETTINGS = /^(Settings|Cài đặt)$/;
const COMFORTABLE = /^(Comfortable|Thoải mái)$/;
const COMPACT = /^(Compact|Thu gọn)$/;

if (process.platform !== "win32") {
  console.error("The density test drives WebView2 and runs on Windows only.");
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

const profile = mkdtempSync(join(tmpdir(), "dewee-density-"));
let app;
let browser;

/** Starts the app on the test profile and returns its main page. */
async function launch(run) {
  if (await debugPortAnswers()) throw new Error(`Something already answers on debug port ${PORT}.`);
  const appLog = openSync(join(options.out, `app-${run}.log`), "w");
  app = spawn(options.app, [], {
    stdio: ["ignore", appLog, appLog],
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile },
  });
  app.exited = new Promise((done) => app.once("exit", (code) => done(code)));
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
  return page;
}

/**
 * Quits the app the way its window's close button does (taskkill without /F sends the
 * window WM_CLOSE), so WebView2 writes its storage to the profile as on a real quit.
 */
async function quit() {
  await browser?.close().catch(() => {});
  browser = undefined;
  try {
    execFileSync("taskkill", ["/PID", String(app.pid)], { stdio: "ignore" });
  } catch {
    // Already gone.
  }
  const code = await Promise.race([app.exited, sleep(20_000).then(() => "still running")]);
  if (code !== 0) throw new Error(`The app did not quit cleanly (exit: ${code}).`);
  // WebView2's own processes let go of the profile shortly after the app ends.
  await sleep(2000);
}

/** The document's density, and the row padding token it resolves to. */
const densityOf = (page) =>
  page.evaluate(() => ({
    density: document.documentElement.dataset.density ?? "unset",
    rowY: getComputedStyle(document.documentElement).getPropertyValue("--space-row-y").trim(),
  }));

async function openSettings(page) {
  await page.getByRole("link", { name: SETTINGS }).first().click({ timeout: 60_000 });
  await page.getByRole("radio", { name: COMFORTABLE }).waitFor({ timeout: 30_000 });
}

const checked = (page, name) => page.getByRole("radio", { name }).isChecked();

async function main() {
  mkdirSync(options.out, { recursive: true });
  if (isRunning("dewee-desktop.exe") || isRunning("Dewee.exe")) {
    throw new Error("A Dewee app is already running and would take over this launch. Quit it first.");
  }

  // 1. A new device.
  let page = await launch("first");
  await openSettings(page);
  let seen = await densityOf(page);
  check(
    "1. a new device starts Comfortable",
    (await checked(page, COMFORTABLE)) &&
      !(await checked(page, COMPACT)) &&
      seen.density === "comfortable" &&
      seen.rowY === ROW_Y.comfortable,
    JSON.stringify(seen),
  );

  // 2. The keyboard switches to Compact, with reduced motion and in the dark theme.
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await page.getByRole("radio", { name: COMFORTABLE }).focus();
  await page.keyboard.press("ArrowRight");
  await sleep(300);
  seen = await densityOf(page);
  const media = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme ?? "unset",
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
  }));
  await page.screenshot({ path: join(options.out, "compact.png") }).catch(() => {});
  check(
    "2. the arrow key switches to Compact, and the tokens follow (reduced motion, dark)",
    (await checked(page, COMPACT)) &&
      seen.density === "compact" &&
      seen.rowY === ROW_Y.compact &&
      media.theme === "dark" &&
      media.reducedMotion,
    `${JSON.stringify(seen)}, ${JSON.stringify(media)}`,
  );
  await quit();

  // 3. and 4. A relaunch on the same device.
  page = await launch("relaunch");
  const atLaunch = await densityOf(page);
  // Load the page again with a probe that runs before any of its scripts. It records the
  // root when the parser inserts <body> (a mutation observer, run before any later script),
  // in the first animation frame (frame callbacks run before that frame is painted, so this
  // is what the first paint uses), and at DOMContentLoaded. The start-up script runs in
  // <head>, so it must have set the density before all three.
  await page.addInitScript(() => {
    const root = () => document.documentElement?.dataset.density ?? "unset";
    const seen = {};
    window.__densityProbe = seen;
    new MutationObserver((_, observer) => {
      if (!document.body) return;
      seen.body = root();
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
    requestAnimationFrame(() => {
      seen.firstFrame = root();
    });
    document.addEventListener("DOMContentLoaded", () => {
      seen.domContentLoaded = root();
    });
  });
  await page.reload({ waitUntil: "load" });
  await sleep(500);
  const probe = await page.evaluate(() => window.__densityProbe ?? {});
  await openSettings(page);
  check(
    "3. Compact is kept across a relaunch",
    atLaunch.density === "compact" && atLaunch.rowY === ROW_Y.compact && (await checked(page, COMPACT)),
    JSON.stringify(atLaunch),
  );
  check(
    "4. the kept density is on the root at <body>, in the first frame and at DOMContentLoaded",
    probe.body === "compact" && probe.firstFrame === "compact" && probe.domContentLoaded === "compact",
    JSON.stringify(probe),
  );

  // 5. Back to Comfortable, with the keyboard again.
  await page.getByRole("radio", { name: COMPACT }).focus();
  await page.keyboard.press("ArrowLeft");
  await sleep(300);
  seen = await densityOf(page);
  check(
    "5. Comfortable restores its tokens",
    (await checked(page, COMFORTABLE)) && seen.density === "comfortable" && seen.rowY === ROW_Y.comfortable,
    JSON.stringify(seen),
  );
  await quit();
}

let status = 0;
try {
  await main();
  status = results.every((r) => r.pass) ? 0 : 1;
} catch (error) {
  console.error(`The density test could not run: ${error instanceof Error ? error.message : error}`);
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
