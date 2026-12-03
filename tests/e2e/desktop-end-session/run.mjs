// End-session test for Dewee Desktop on Windows: logging off or shutting down while unsent
// work would be lost.
//
// Launches the same debug demo build as the escape test (built with the loopback DevTools
// port from `../desktop-escape/debug-port-config.mjs`), with a throwaway WebView2 profile,
// and attaches Playwright over CDP to type in the composer and read the screen. It then
// sends the main window the messages Windows sends every app before and when a session
// ends (WM_QUERYENDSESSION, WM_ENDSESSION) through `end-session.ps1`, and checks:
//
//   1. With nothing unsent, the app lets the session end and asks nothing.
//   2. With a draft, it holds the session open (answers 0), gives Windows a reason in the
//      app's words, and shows the app's own close prompt.
//   3. When the session end is cancelled, the app stays and Stay keeps the draft.
//   4. Moving to another screen keeps the report, so the session is still held open.
//   5. Once the draft is gone, it lets the session end again and withdraws the reason,
//      even when no WM_ENDSESSION came after the refusal.
//   6. When the session ends, the runtime's own exit is not held back.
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
const DRAFT = "unsent draft from the windows runner";
// The app's words (packages/app-core/src/features/conversation/messages.ts), in either
// language the runner may pick.
const REASONS = ["Dewee has 1 draft that would be lost.", "Dewee còn 1 bản nháp sẽ bị mất."];
const PROMPT_TITLES = [
  "Close Dewee with unsent messages, drafts or files?",
  "Đóng Dewee khi còn tin chưa gửi xong, bản nháp hoặc tệp đính kèm?",
];
const STAY = /^(Stay|Ở lại)$/;
// Long enough for the WebView's report to reach the host after a change.
const SETTLE = 1500;

if (process.platform !== "win32") {
  console.error("The end-session test sends Windows messages and runs on Windows only.");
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

function win32(action, target, ends) {
  const args = ["-NoProfile", "-NonInteractive", "-File", join(here, "end-session.ps1"), action, String(target)];
  if (ends !== undefined) args.push("-Ends", String(ends));
  return execFileSync("powershell.exe", args, { encoding: "utf8" }).trim();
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

/** Whether the app's close prompt is on screen. */
async function promptShows(page) {
  for (const title of PROMPT_TITLES) {
    if (await page.getByRole("dialog", { name: title }).isVisible()) return true;
  }
  return false;
}

let app;
let browser;
const profile = mkdtempSync(join(tmpdir(), "dewee-end-session-"));

async function main() {
  mkdirSync(options.out, { recursive: true });
  if (isRunning("dewee-desktop.exe") || isRunning("Dewee.exe")) {
    throw new Error("A Dewee app is already running and would take over this launch. Quit it first.");
  }
  if (await debugPortAnswers()) throw new Error(`Something already answers on debug port ${PORT}.`);

  const appLog = openSync(join(options.out, "app.log"), "w");
  app = spawn(options.app, [], {
    stdio: ["ignore", appLog, appLog],
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile },
  });
  const exited = new Promise((done) => app.once("exit", (code) => done(code)));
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

  let hwnd = "0";
  for (let i = 0; i < 40 && hwnd === "0"; i += 1) {
    hwnd = win32("hwnd", app.pid);
    if (hwnd === "0") await sleep(500);
  }
  if (hwnd === "0") throw new Error("The app has no main window handle.");

  await page
    .getByRole("link", { name: /^(Chat|Trò chuyện)$/ })
    .first()
    .click({ timeout: 60_000 });
  const composer = page.getByRole("textbox").last();
  await composer.waitFor({ timeout: 30_000 });
  await sleep(SETTLE);

  // 1. Nothing unsent.
  let answer = win32("query", hwnd);
  await sleep(SETTLE);
  check("1. nothing unsent: the session may end, and nothing asks", answer === "sent=true result=1" && !(await promptShows(page)), answer);
  win32("end", hwnd, 0);

  // 2. A draft.
  await composer.fill(DRAFT);
  await sleep(SETTLE);
  answer = win32("query", hwnd);
  const reason = win32("reason", hwnd);
  await sleep(SETTLE);
  const asked = await promptShows(page);
  await page.screenshot({ path: join(options.out, "draft-query.png") }).catch(() => {});
  check(
    "2. a draft: the session is held open, with the app's reason, and the close prompt shows",
    answer === "sent=true result=0" && REASONS.some((r) => reason === `reason=${r}`) && asked && app.exitCode === null,
    `${answer}; ${reason}; prompt ${asked ? "shown" : "not shown"}`,
  );

  // 3. The user cancels the session end in Windows, then answers the prompt with Stay.
  win32("end", hwnd, 0);
  const afterCancel = win32("reason", hwnd);
  const stayed = await page
    .getByRole("button", { name: STAY })
    .click({ timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  await sleep(SETTLE);
  const kept = await composer.inputValue();
  check(
    "3. the session end is cancelled: the reason is withdrawn, the app stays and Stay keeps the draft",
    afterCancel.startsWith("none") && app.exitCode === null && stayed && kept === DRAFT && !(await promptShows(page)),
    `reason after: ${afterCancel}; Stay ${stayed ? "pressed" : "not found"}; composer: ${JSON.stringify(kept)}`,
  );

  // 4. Moving to another screen (a route change inside the page) keeps the report: the
  // draft is still kept, so the session is still held open.
  await page
    .getByRole("link", { name: /^(Settings|Cài đặt)$/ })
    .first()
    .click({ timeout: 10_000 });
  await sleep(SETTLE);
  const route = await page.evaluate(() => location.hash);
  answer = win32("query", hwnd);
  await sleep(SETTLE);
  const askedThere = await promptShows(page);
  // No WM_ENDSESSION follows this time, as when Windows does not send it to a window that
  // refused: item 5 checks that the reason is withdrawn anyway.
  const reasonThere = win32("reason", hwnd);
  const stayedThere = await page
    .getByRole("button", { name: STAY })
    .click({ timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  check(
    "4. after moving to Settings: the session is still held open, and the prompt shows",
    answer === "sent=true result=0" &&
      REASONS.some((r) => reasonThere === `reason=${r}`) &&
      askedThere &&
      stayedThere &&
      app.exitCode === null,
    `route ${route}; ${answer}; ${reasonThere}; prompt ${askedThere ? "shown" : "not shown"}`,
  );
  await page
    .getByRole("link", { name: /^(Chat|Trò chuyện)$/ })
    .first()
    .click({ timeout: 10_000 });
  await composer.waitFor({ timeout: 30_000 });

  // 5. The draft is gone.
  await composer.fill("");
  await sleep(SETTLE);
  answer = win32("query", hwnd);
  const reasonAfter = win32("reason", hwnd);
  await sleep(SETTLE);
  check(
    "5. the draft is gone: the session may end again, the earlier reason is withdrawn, and nothing asks",
    answer === "sent=true result=1" && reasonAfter.startsWith("none") && !(await promptShows(page)),
    `${answer}; ${reasonAfter}`,
  );

  // 6. The session ends. The runtime (tao) ends the process on WM_ENDSESSION itself; this
  // checks that nothing here keeps it from doing so.
  await browser.close().catch(() => {});
  browser = undefined;
  const ended = win32("end-all", app.pid).replaceAll(/\s+/g, " ");
  const code = await Promise.race([exited, sleep(15_000).then(() => "still running")]);
  check("6. the session ends: the runtime exits cleanly, nothing holds it back", code === 0, `${ended}; exit ${code}`);
}

let status = 0;
try {
  await main();
  status = results.every((r) => r.pass) ? 0 : 1;
} catch (error) {
  console.error(`The end-session test could not run: ${error instanceof Error ? error.message : error}`);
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
    // WebView2 may still hold the profile for a moment after the app ends.
    console.warn(`Could not remove the WebView2 profile ${profile}: ${error instanceof Error ? error.message : error}`);
  }
}
process.exit(status);
