// The PWA update flow in a real browser, across four simulated deploys of the web app.
//
// Each "deploy" restarts the local Worker (`wrangler dev`, the web-worker package's own
// config) over another build from `build.mjs`, on the same origin, so the browser sees what
// a real deploy gives it: new HTML, a new `/sw.js` and new hashed assets, served with the
// Worker's own cache and security headers. The browser keeps its profile throughout.
//
// The case (issue #168):
//   1. Deploy v1 and open the app in two tabs: A, and B with unsent text in a composer.
//   2. Deploy v2; A is asked to update and presses Later: the prompt goes, v2's worker keeps
//      waiting and A is not reloaded.
//   3. Deploy v3; the browser finds v3's worker (as its own update check would), then A
//      reloads while online and loads v3 from the network.
//   4. A never shows the "updated in another tab" notice, which belongs to tabs that did not
//      take the update themselves. It is watched in every document A loads, from first paint.
//   5. A is asked to update and presses Reload now, then runs v3, controlled by a service
//      worker that is still registered after the activation fallback window (pwa.ts). As A
//      presses it, B reads its session from the BFF eight times, 10 ms apart: ordinary
//      traffic that, if it reached the outgoing worker just after SKIP_WAITING, would hold
//      the activation in Chromium for 5 minutes (sw.ts, `staticRoutes`).
//   6. B is told the app was updated in another tab, keeps its text and is never reloaded.
//      Offline, a new tab still opens v3 from the precache; in Chromium, its build files
//      come straight from Cache Storage by the worker's static routes.
//   7. Deploy v4; A is asked to update again.
//
//   It also checks that A's precached index.html (the offline shell) ends up v3's, and that
//   A's page loads carry the Worker's current content policy rather than a stored one: each
//   deploy names its own frame origin, so an earlier deploy's policy does not match.
//   Because v3's worker is already waiting when A reloads, A is always asked (pwa.ts asks
//   whenever the waiting worker was there at load), so a pass means Reload now was taken.
//
// Setup:  pnpm install at the repo root (web app and web-worker), then in this folder
//         pnpm install --ignore-workspace && pnpm exec playwright-core install chromium webkit
// Build:  node build.mjs            (four demo builds in ./builds)
// Usage:  node run.mjs [--browsers chromium,webkit] [--path /] [--port 5173] [--headed] [--out <dir>]
//         From Git Bash on Windows, set MSYS_NO_PATHCONV=1, or `--path /inbox` is rewritten
//         into a Windows path and the page load fails with "invalid URL".
//         Folders (--out, --builds) are resolved by the script, as Git Bash maps them: a
//         one-letter top folder is a drive (/d/Temp/x is D:\Temp\x). Any other absolute path
//         without a drive, and an empty value, are refused.
// CI:     .github/workflows/pwa-update-e2e.yml runs it on Linux with both browsers.
// Everything runs on this machine: a local Worker on localhost serves the builds in turn;
// nothing is deployed anywhere. WebKit gets the Worker over local https (see SCHEME).
// Exits 0 when every check passes in every browser, 1 when one fails, 2 when the run cannot start.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, webkit } from "playwright-core";
import { activationTimeoutMs, entryOf, here, localPath, VERSIONS } from "./shared.mjs";

const { values: options } = parseArgs({
  options: {
    browsers: { type: "string", default: "chromium,webkit" },
    // The Worker's local config expects this origin (APP_ORIGIN in wrangler.jsonc).
    port: { type: "string", default: "5173" },
    headed: { type: "boolean", default: false },
    // The page tab A opens and reloads; the issue's case opens the app at its root.
    path: { type: "string", default: "/" },
    builds: { type: "string", default: resolve(here, "builds") },
    out: { type: "string", default: resolve(here, "evidence") },
  },
});

/**
 * The scheme each browser gets. The Worker's content policy has `upgrade-insecure-requests`:
 * Chromium leaves http://localhost alone, but WebKit upgrades every subresource to https,
 * so in WebKit the local Worker serves https with its own self-signed certificate, which
 * that context accepts. Chromium stays on http, since it will not register a service worker
 * from a certificate it had to ignore.
 */
const SCHEME = { chromium: "http", webkit: "https" };
let ORIGIN = `http://localhost:${options.port}`;
// Folders are resolved here, not by the shell, so a Git Bash path cannot land elsewhere.
let BUILDS;
let OUT;
try {
  BUILDS = localPath(options.builds);
  OUT = localPath(options.out);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}
const WORKER = resolve(here, "../../../apps/web-worker");
// Run with this Node rather than through the shell shim, so stopping it stops its whole tree.
const WRANGLER = join(WORKER, "node_modules", "wrangler", "bin", "wrangler.js");
/** A conversation the demo build opens, with a composer. */
const ROOM = "/chat/ops-don-hang";
const DRAFT = "unsent text that must survive";
/** `ACTIVATION_TIMEOUT_MS` in apps/web/src/pwa.ts, plus a margin. */
let PAST_FALLBACK_MS;
try {
  PAST_FALLBACK_MS = activationTimeoutMs() + 2_000;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}
const STEP_TIMEOUT = 30_000;
/** How long the Worker gets to exit after SIGTERM before it is killed. */
const STOP_GRACE_MS = 5_000;
const FIRST_INSTALL_TIMEOUT = 90_000;

const NOTICES = {
  updateReady: "A new version of Dewee Chat is ready",
  updatedElsewhere: "Dewee Chat was updated in another tab",
};
const TEXT = { ...NOTICES, later: "Later", reloadNow: "Reload now" };

const BROWSERS = { chromium, webkit };
const chosen = options.browsers.split(",").map((b) => b.trim());
for (const name of chosen) {
  if (!(name in BROWSERS)) {
    console.error(`Unknown browser "${name}"; use chromium and/or webkit.`);
    process.exit(2);
  }
}
const entries = {};
for (const version of VERSIONS) {
  const dir = join(BUILDS, version);
  if (!existsSync(join(dir, "index.html"))) {
    console.error(`Missing build ${dir}. Run \`node build.mjs\` first.`);
    process.exit(2);
  }
  entries[version] = entryOf(dir);
}
if (new Set(Object.values(entries)).size !== VERSIONS.length) {
  console.error("Two builds share an entry script, so a page's version cannot be told apart.");
  process.exit(2);
}

// ---- The local Worker ------------------------------------------------------------------

let worker = null;
const state = mkdtempSync(join(tmpdir(), "dewee-pwa-update-"));
/** Browser profiles still on disk, and the open browser, for the cleanup below. */
const profiles = new Set();
let openContext = null;

/** Removes a folder of this run, logging rather than throwing if it cannot. */
function removeFolder(dir) {
  try {
    // A browser or Worker that has just exited may hold files for a moment.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    console.error(`could not remove ${dir}: ${error instanceof Error ? error.message : error}`);
  }
}

/** Removes this run's folders. */
function removeFolders() {
  for (const dir of [...profiles, state]) {
    removeFolder(dir);
    profiles.delete(dir);
  }
}

// Interrupted (Ctrl+C, or the CI job's cancel): close the browser, stop the Worker, which
// runs in its own process group and would not get the signal, and remove the folders.
let stopping = false;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    // The run fails once the browser closes; its own ending must not replace this code.
    process.exitCode = code;
    console.error(`\n${signal}: stopping the local Worker and removing this run's folders`);
    void (async () => {
      await openContext?.close().catch(() => undefined);
      await stopWorker();
      removeFolders();
      process.exit(code);
    })();
  });
}

/**
 * True when anything accepts a connection on the test port. A TCP connect, not a request:
 * a stuck server that accepts but never answers still holds the port.
 */
async function portInUse() {
  const accepts = (host) =>
    new Promise((done) => {
      const socket = connect({ host, port: Number(options.port) });
      const finish = (open) => {
        socket.destroy();
        done(open);
      };
      socket.setTimeout(1_000, () => finish(false));
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
  return (await Promise.all(["127.0.0.1", "::1"].map(accepts))).some(Boolean);
}

/** Signals the Worker's whole process group (it runs detached outside Windows). */
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    /* already gone */
  }
}

/**
 * Stops the Worker this run started, and waits until its port is free. Outside Windows it
 * asks the process group to stop, and kills it if it has not exited within a few seconds.
 */
async function stopWorker() {
  if (!worker) return;
  const child = worker;
  worker = null;
  const exited = (ms) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve(true)
      : Promise.race([
          new Promise((done) => child.once("exit", () => done(true))),
          new Promise((done) => setTimeout(() => done(false), ms)),
        ]);
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    // Its state folder is removed next, which fails while the process still holds it.
    if (!(await exited(STOP_GRACE_MS))) console.error(`[worker] still running ${STOP_GRACE_MS / 1000} s after taskkill`);
  } else if (child.exitCode === null && child.signalCode === null) {
    signalGroup(child.pid, "SIGTERM");
    if (!(await exited(STOP_GRACE_MS))) {
      console.error(`[worker] still running ${STOP_GRACE_MS / 1000} s after SIGTERM; killing it`);
      signalGroup(child.pid, "SIGKILL");
    }
  }
  const deadline = Date.now() + 15_000;
  while ((await portInUse()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
}

/** The body at `url`, from this machine's local Worker; its https certificate is self-signed. */
function getText(url) {
  return new Promise((done, fail) => {
    const req = (url.startsWith("https:") ? https : http).get(url, { rejectUnauthorized: false, timeout: 5_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => done(body));
      res.on("error", fail);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", fail);
  });
}

async function serving(version) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const html = await getText(`${ORIGIN}/`);
      if (html.includes(entries[version])) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`The local Worker did not start serving ${version} within 60 s`);
}

/** A sandbox origin of each deploy's own, which the Worker writes into `frame-src`. */
const frameOrigin = (version) => `http://127.0.0.1:91${VERSIONS.indexOf(version) + 1}0`;
/** The deploy the local Worker serves now. */
let deployed = "";

/**
 * Stands in for a deploy, locally: the local Worker (`wrangler dev`, never `wrangler deploy`)
 * restarts over the next build, on the same localhost origin. Nothing leaves this machine.
 */
async function serveBuild(version) {
  await stopWorker();
  // Never another process's server: the run would test whatever that one serves.
  if (await portInUse()) throw new Error(`${ORIGIN} is already in use by another process; stop it or pass --port`);
  worker = spawn(
    process.execPath,
    [
      WRANGLER,
      "dev",
      "--assets",
      join(BUILDS, version),
      "--port",
      options.port,
      "--local-protocol",
      SCHEME[current],
      "--persist-to",
      state,
      "--log-level",
      "warn",
      // Each deploy sends its own content policy, so a stored page's policy stands out.
      "--var",
      `DEWEE_CHAT_APP_VIEW_ORIGIN:${frameOrigin(version)}`,
    ],
    {
      cwd: WORKER,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  worker.stderr.on("data", (d) => process.stderr.write(`[worker] ${d}`));
  await serving(version);
  deployed = version;
  log(`serving ${version} locally`);
}

// ---- Checks ----------------------------------------------------------------------------

let current = "";
const results = [];
/** What each browser showed beyond the checks, kept in results.json. */
const observations = {};
function log(message) {
  console.log(`[${current}] ${message}`);
}
function check(name, ok, detail = "") {
  results.push({ browser: current, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${current}] ${name}${detail ? ` (${detail})` : ""}`);
}

/**
 * Eight BFF session reads from `page`, 10 ms apart, as an open tab's own traffic. Each must get
 * an answer (any HTTP status): a burst that did not run would turn the update check into one
 * without traffic.
 */
async function bffBurst(page) {
  const statuses = await page.evaluate(async () => {
    const reads = [];
    for (let i = 0; i < 8; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      reads.push(fetch(`/bff/session?burst=${i}`).then((r) => r.status));
    }
    return Promise.all(reads);
  });
  check(
    "B's BFF reads during Reload now all got an answer",
    statuses.length === 8 && statuses.every((s) => s > 0),
    JSON.stringify(statuses),
  );
}
/** The build a page runs, as its entry script marked it. */
const versionOf = (page) => page.evaluate(() => globalThis.__deweeTestBuild ?? null);
const markPage = (page) =>
  page.evaluate(() => {
    globalThis.__sameDocument = true;
  });
const sameDocument = (page) => page.evaluate(() => globalThis.__sameDocument === true);
const visible = (page, text) => page.getByText(text, { exact: true }).isVisible();

/** Waits for a controlling service worker; the first visit is not controlled, so it reloads once. */
async function controlled(page) {
  // The first install precaches the whole shell, which takes longer on a busy machine.
  await until(
    page,
    "a service worker is active",
    async () => !!(await navigator.serviceWorker.getRegistration())?.active,
    FIRST_INSTALL_TIMEOUT,
  );
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload();
  await until(page, "the service worker controls the page", () => !!navigator.serviceWorker.controller);
}

/** Polls `predicate` in the page until it holds, failing after STEP_TIMEOUT. */
async function until(page, what, predicate, timeout = STEP_TIMEOUT) {
  const deadline = Date.now() + timeout;
  while (!(await page.evaluate(predicate))) {
    if (Date.now() > deadline) throw new Error(`${what}: not within ${timeout / 1000} s`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Fails a step that does not settle within STEP_TIMEOUT, instead of hanging the run. */
function withTimeout(promise, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${STEP_TIMEOUT / 1000} s`)), STEP_TIMEOUT);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** The version of each precached index.html, the page an offline load gets. */
const precachedShells = (page) =>
  page.evaluate(async (byVersion) => {
    const found = [];
    for (const key of await caches.keys()) {
      const cache = await caches.open(key);
      for (const request of await cache.keys()) {
        if (new URL(request.url).pathname !== "/index.html") continue;
        const html = await (await cache.match(request))?.text();
        found.push(Object.keys(byVersion).find((v) => html?.includes(byVersion[v])) ?? "unknown");
      }
    }
    return found;
  }, entries);

/** Asks the browser to look for a new `/sw.js` now, as its periodic and navigation checks would. */
const checkForUpdate = (page) =>
  withTimeout(
    page.evaluate(async () => {
      await (await navigator.serviceWorker.getRegistration())?.update();
    }),
    "the update check",
  );

/** The notices each page has shown, in any document it loaded, as the watcher below reports them. */
const shown = new WeakMap();
const hasShown = (page, text) => shown.get(page)?.has(text) === true;

/**
 * Watches every document of every page from its first paint, so a notice that flashes while
 * a page loads, or in a document a reload replaced, is still seen.
 */
async function watchNotices(context) {
  await context.exposeBinding("__deweeTestNotice", ({ page }, text) => {
    if (!shown.has(page)) shown.set(page, new Set());
    shown.get(page).add(text);
  });
  await context.addInitScript((texts) => {
    const reported = new Set();
    const look = () => {
      // biome-ignore lint/performance/useDomNodeTextContent: only text a person can see counts as shown.
      const seen = document.body?.innerText ?? "";
      for (const text of texts) {
        if (!reported.has(text) && seen.includes(text)) {
          reported.add(text);
          globalThis.__deweeTestNotice?.(text);
        }
      }
    };
    new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true });
    document.addEventListener("DOMContentLoaded", look);
  }, Object.values(NOTICES));
}

/** The content policy the local Worker serves for `path` now. */
function livePolicy(path) {
  return new Promise((done, fail) => {
    const url = `${ORIGIN}${path}`;
    const req = (url.startsWith("https:") ? https : http).get(url, { rejectUnauthorized: false, timeout: 5_000 }, (res) => {
      res.resume();
      done(res.headers["content-security-policy"] ?? null);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", fail);
  });
}

/** Checks that a page load got the Worker's current content policy, not a stored one. */
async function checkPolicy(what, response) {
  const got = (await response?.allHeaders().catch(() => undefined))?.["content-security-policy"] ?? null;
  const want = await livePolicy(options.path);
  // The live policy names this deploy's frame origin; an earlier deploy's would not match.
  const named = want?.includes(`frame-src ${frameOrigin(deployed)}`) === true;
  check(
    `${what} has the Worker's current content policy (${deployed}'s)`,
    named && got === want,
    !named ? `the Worker's policy does not name ${deployed}'s frame origin: ${want}` : got === want ? "" : `got ${got}, want ${want}`,
  );
}

/** Resolves with the next top-level page load response of `page`. */
const nextPageLoad = (page) =>
  page.waitForResponse((r) => r.request().isNavigationRequest() && r.frame() === page.mainFrame(), { timeout: STEP_TIMEOUT });

async function runIn(name) {
  current = name;
  ORIGIN = `${SCHEME[name]}://localhost:${options.port}`;
  const profile = mkdtempSync(join(tmpdir(), `dewee-pwa-${name}-`));
  profiles.add(profile);
  const context = await BROWSERS[name].launchPersistentContext(profile, {
    headless: !options.headed,
    serviceWorkers: "allow",
    // Only the local Worker's self-signed certificate (WebKit runs on https).
    ignoreHTTPSErrors: SCHEME[name] === "https",
    // This run's own handlers close the browser, stop the Worker and remove the folders.
    handleSIGINT: false,
    handleSIGTERM: false,
  });
  // Page loads that wait on the local Worker or a first install take longer on a busy machine.
  context.setDefaultNavigationTimeout(FIRST_INSTALL_TIMEOUT);
  openContext = context;
  try {
    await watchNotices(context);
    // 1. v1 in two tabs; B has unsent text.
    await serveBuild("v1");
    const a = context.pages()[0] ?? (await context.newPage());
    await a.goto(`${ORIGIN}${options.path}`);
    log("A waits for its service worker");
    await controlled(a);
    log("opening B with unsent text");
    const b = await context.newPage();
    await b.goto(`${ORIGIN}${ROOM}`);
    const box = b.getByRole("textbox", { name: "Message" });
    await box.fill(DRAFT);
    await markPage(b);
    check("both tabs run v1", (await versionOf(a)) === "v1" && (await versionOf(b)) === "v1");

    // 2. v2: A is asked, and presses Later.
    await serveBuild("v2");
    await checkForUpdate(a);
    await a.getByText(TEXT.updateReady, { exact: true }).waitFor({ timeout: STEP_TIMEOUT });
    await markPage(a);
    await a.getByRole("button", { name: TEXT.later }).click();
    const hidden = await a
      .getByText(TEXT.updateReady, { exact: true })
      .waitFor({ state: "hidden", timeout: STEP_TIMEOUT })
      .then(() => true)
      .catch(() => false);
    check("Later hides the update prompt", hidden);
    // Later postpones: v2's worker keeps waiting, and A keeps its document.
    const postponed = await a.evaluate(async () => {
      const waiting = (await navigator.serviceWorker.getRegistration())?.waiting ?? null;
      globalThis.__postponed = waiting;
      return waiting?.state ?? null;
    });
    check(
      "after Later, v2's worker still waits and A was not reloaded",
      postponed === "installed" && (await sameDocument(a)),
      `waiting: ${postponed}`,
    );

    // 3. v3: the browser finds v3's worker, which replaces v2's as the waiting one; then A
    // reloads while online. A's controller is still v1's worker, whose precache lookups use
    // v1's revisions, so a v3 page can only come from the network.
    await serveBuild("v3");
    await checkForUpdate(a);
    await until(
      a,
      "v3's worker is waiting",
      async () => {
        const waiting = (await navigator.serviceWorker.getRegistration())?.waiting;
        return !!waiting && waiting !== globalThis.__postponed && waiting.state === "installed";
      },
      FIRST_INSTALL_TIMEOUT,
    );
    const reloaded = await a.reload();
    check("A loads v3 from the network on reload", (await versionOf(a)) === "v3", `runs ${await versionOf(a)}`);
    await checkPolicy("A's reload", reloaded);

    // 5 (first half). v3's worker was waiting when A loaded, so A is asked; it presses Reload now.
    const asked = await a
      .getByText(TEXT.updateReady, { exact: true })
      .waitFor({ timeout: STEP_TIMEOUT })
      .then(() => true)
      .catch(() => false);
    check("A is asked to update after its reload", asked);
    if (asked) {
      const [load] = await Promise.all([
        nextPageLoad(a),
        a.waitForEvent("load", { timeout: STEP_TIMEOUT }),
        a.getByRole("button", { name: TEXT.reloadNow }).click(),
        bffBurst(b),
      ]);
      log("pressed Reload now");
      await checkPolicy("Reload now's page load", load);
    }
    await markPage(a);
    await a.waitForTimeout(PAST_FALLBACK_MS);

    // 4. No false notice in A.
    check(
      "A never shows the updated-in-another-tab notice",
      !hasShown(a, TEXT.updatedElsewhere) && !(await visible(a, TEXT.updatedElsewhere)),
    );

    // 5. A runs v3 under v3's worker, which the 10 s fallback did not remove.
    check("A runs v3", (await versionOf(a)) === "v3", `runs ${await versionOf(a)}`);
    check("A was not reloaded again after the fallback window", await sameDocument(a));
    const registration = async () => {
      const regs = await navigator.serviceWorker.getRegistrations();
      return {
        registrations: regs.length,
        controlled: !!navigator.serviceWorker.controller,
        active: regs[0]?.active?.state ?? null,
        waiting: !!regs[0]?.waiting,
      };
    };
    // The worker's state is read in B: WebKit leaves a page that loaded while the worker was
    // activating with "activating" for good, while every other page sees "activated".
    const sw = await a.evaluate(registration);
    const seenFromB = await b.evaluate(registration);
    observations[name] = { activeStateSeenByA: sw.active, activeStateSeenByB: seenFromB.active };
    check(
      "the service worker is still registered and controls A",
      sw.registrations === 1 && sw.controlled && !sw.waiting && seenFromB.active === "activated",
      `A: ${JSON.stringify(sw)}; B: ${JSON.stringify(seenFromB)}`,
    );
    // 5 (second half). The offline shell is the version A runs: v3's worker, now active,
    // precached it and keeps it (apps/web/src/precache-repair.ts).
    const shells = await precachedShells(a);
    log(`precached shells after the fallback window: ${JSON.stringify(shells)}`);
    check("the offline shell is v3's", JSON.stringify(shells) === '["v3"]', `precached shells: ${JSON.stringify(shells)}`);
    check("A is not asked again after Reload now", !(await visible(a, TEXT.updateReady)) && (await sameDocument(a)));

    // 6. B: told, text kept, never reloaded.
    await b
      .getByText(TEXT.updatedElsewhere, { exact: true })
      .waitFor({ timeout: STEP_TIMEOUT })
      .catch(() => undefined);
    check("B is told the app was updated in another tab", hasShown(b, TEXT.updatedElsewhere) && (await visible(b, TEXT.updatedElsewhere)));
    check("B is never reloaded", await sameDocument(b));
    check("B keeps its unsent text", (await box.inputValue()) === DRAFT);
    check("B still runs v1 until its person reloads", (await versionOf(b)) === "v1");

    // 6 (offline). With the network gone, a new tab still opens v3 from v3's worker: the shell
    // from the worker, its build files from the precache (in Chromium, straight from Cache
    // Storage by the worker's static routes; sw.ts `staticRoutes`).
    const offlineTab = await context.newPage();
    try {
      await context.setOffline(true);
      await offlineTab.goto(`${ORIGIN}${options.path}`, { timeout: STEP_TIMEOUT });
      await offlineTab.waitForFunction(() => globalThis.__deweeTestBuild !== undefined, null, { timeout: STEP_TIMEOUT });
      check("offline, a new tab opens v3 from the precache", (await versionOf(offlineTab)) === "v3", `runs ${await versionOf(offlineTab)}`);
      if (current === "chromium") {
        // Chromium reports the route each request took: every build file must have come from
        // Cache Storage by the `/assets/*` rule, not from the worker's fetch listener.
        const builds = await offlineTab.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .filter((entry) => new URL(entry.name).pathname.startsWith("/assets/"))
            .map((entry) => ({
              path: new URL(entry.name).pathname,
              route: entry.workerFinalRouterSource ?? null,
              delivery: "deliveryType" in entry ? entry.deliveryType : null,
            })),
        );
        log(`offline build files: ${JSON.stringify(builds)}`);
        const strays = builds.filter(({ route, delivery }) => route !== "cache" || (delivery !== null && delivery !== "cache-storage"));
        check(
          "offline, the new tab's build files came straight from Cache Storage",
          builds.length > 0 && strays.length === 0,
          `${builds.length} build files; not from the cache route: ${JSON.stringify(strays)}`,
        );
      }
    } catch (error) {
      check("offline, a new tab opens v3 from the precache", false, String(error).split("\n")[0]);
    } finally {
      await context.setOffline(false);
      await offlineTab.close();
    }

    // 7. The next deploy: A, whose page may have kept a stale worker state, is still asked.
    await serveBuild("v4");
    await checkForUpdate(a);
    const askedAgain = await a
      .getByText(TEXT.updateReady, { exact: true })
      .waitFor({ timeout: FIRST_INSTALL_TIMEOUT })
      .then(() => true)
      .catch(() => false);
    check("A is asked to update again when v4 is deployed", askedAgain && (await sameDocument(a)));

    mkdirSync(OUT, { recursive: true });
    await a.screenshot({ path: join(OUT, `${name}-tab-a.png`) });
    await b.screenshot({ path: join(OUT, `${name}-tab-b.png`) });
  } catch (error) {
    check("the run completes", false, error instanceof Error ? error.message : String(error));
  } finally {
    openContext = null;
    await context.close().catch(() => undefined);
    await stopWorker();
    removeFolder(profile);
    profiles.delete(profile);
  }
}

let code = 0;
try {
  for (const name of chosen) {
    if (stopping) break;
    try {
      await runIn(name);
    } catch (error) {
      console.error(`[${name}] cannot run:`, error);
      code = 2;
    }
  }
} finally {
  // The results come first: a cleanup problem is logged, never in their place.
  const failed = results.filter((r) => !r.ok);
  try {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, "results.json"), `${JSON.stringify({ entries, observations, results }, null, 2)}\n`);
  } catch (error) {
    console.error(`could not write results.json: ${error instanceof Error ? error.message : error}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await stopWorker().catch((error) => console.error(`could not stop the local Worker: ${error}`));
  removeFolders();
  // An interrupted run exits in its signal handler, with 130 or 143.
  if (!stopping) process.exit(code || (failed.length ? 1 : 0));
}
