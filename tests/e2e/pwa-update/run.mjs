// The PWA update flow in a real browser, across three simulated deploys of the web app.
//
// Each "deploy" restarts the local Worker (`wrangler dev`, the web-worker package's own
// config) over another build from `build.mjs`, on the same origin, so the browser sees what
// a real deploy gives it: new HTML, a new `/sw.js` and new hashed assets, served with the
// Worker's own cache and security headers. The browser keeps its profile throughout.
//
// The case (issue #168):
//   1. Deploy v1 and open the app in two tabs: A, and B with unsent text in a composer.
//   2. Deploy v2; A is asked to update and presses Later.
//   3. Deploy v3; A reloads while online.
//   4. A never shows the "updated in another tab" notice, which belongs to tabs that did not
//      take the update themselves.
//   5. A ends on v3, controlled by a service worker that is still registered after the
//      10 s activation fallback. When A is asked to update, it presses Reload now first.
//   6. B is told the app was updated in another tab, keeps its text and is never reloaded.
//
//   It also checks that A's precached index.html (the offline shell) ends up v3's.
//
// Setup:  pnpm install at the repo root (web app and web-worker), then in this folder
//         pnpm install --ignore-workspace && pnpm exec playwright-core install chromium webkit
// Build:  node build.mjs            (three demo builds in ./builds)
// Usage:  node run.mjs [--browsers chromium,webkit] [--path /] [--port 5173] [--headed] [--out <dir>]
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
import { entryOf, here, VERSIONS } from "./shared.mjs";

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
const WORKER = resolve(here, "../../../apps/web-worker");
// Run with this Node rather than through the shell shim, so stopping it stops its whole tree.
const WRANGLER = join(WORKER, "node_modules", "wrangler", "bin", "wrangler.js");
/** A conversation the demo build opens, with a composer. */
const ROOM = "/chat/ops-don-hang";
const DRAFT = "unsent text that must survive";
/** `ACTIVATION_TIMEOUT_MS` in apps/web/src/pwa.ts, plus a margin. */
const PAST_FALLBACK_MS = 12_000;
const STEP_TIMEOUT = 30_000;
const FIRST_INSTALL_TIMEOUT = 90_000;

const TEXT = {
  updateReady: "A new version of Dewee Chat is ready",
  updatedElsewhere: "Dewee Chat was updated in another tab",
  later: "Later",
  reloadNow: "Reload now",
};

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
  const dir = join(options.builds, version);
  if (!existsSync(join(dir, "index.html"))) {
    console.error(`Missing build ${dir}. Run \`node build.mjs\` first.`);
    process.exit(2);
  }
  entries[version] = entryOf(dir);
}
if (new Set(Object.values(entries)).size !== VERSIONS.length) {
  console.error("The three builds share an entry script, so a page's version cannot be told apart.");
  process.exit(2);
}

// ---- The local Worker ------------------------------------------------------------------

let worker = null;
const state = mkdtempSync(join(tmpdir(), "dewee-pwa-update-"));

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

/** Stops the Worker this run started, and waits until its port is free. */
async function stopWorker() {
  if (!worker) return;
  const pid = worker.pid;
  worker = null;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      /* already gone */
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
      join(options.builds, version),
      "--port",
      options.port,
      "--local-protocol",
      SCHEME[current],
      "--persist-to",
      state,
      "--log-level",
      "warn",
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
  log(`serving ${version} locally`);
}

// ---- Checks ----------------------------------------------------------------------------

let current = "";
const results = [];
function log(message) {
  console.log(`[${current}] ${message}`);
}
function check(name, ok, detail = "") {
  results.push({ browser: current, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${current}] ${name}${detail ? ` (${detail})` : ""}`);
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

/** Watches a page for a text from now on, so a notice that comes and goes is still seen. */
async function watchFor(page, text) {
  await page.evaluate((t) => {
    globalThis.__seen ??= {};
    globalThis.__seen[t] = false;
    const look = () => {
      // biome-ignore lint/performance/useDomNodeTextContent: only text a person can see counts as shown.
      if (document.body?.innerText.includes(t)) globalThis.__seen[t] = true;
    };
    look();
    new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true });
  }, text);
  return () => page.evaluate((t) => globalThis.__seen?.[t] === true, text);
}

async function runIn(name) {
  current = name;
  ORIGIN = `${SCHEME[name]}://localhost:${options.port}`;
  const profile = mkdtempSync(join(tmpdir(), `dewee-pwa-${name}-`));
  const context = await BROWSERS[name].launchPersistentContext(profile, {
    headless: !options.headed,
    serviceWorkers: "allow",
    // Only the local Worker's self-signed certificate (WebKit runs on https).
    ignoreHTTPSErrors: SCHEME[name] === "https",
  });
  // Page loads that wait on the local Worker or a first install take longer on a busy machine.
  context.setDefaultNavigationTimeout(FIRST_INSTALL_TIMEOUT);
  try {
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
    await a.getByRole("button", { name: TEXT.later }).click();
    check("Later hides the update prompt", !(await visible(a, TEXT.updateReady)));

    // 3. v3, then A reloads while online.
    await serveBuild("v3");
    await a.reload();
    const sawElsewhere = await watchFor(a, TEXT.updatedElsewhere);
    check("A loads v3 from the network on reload", (await versionOf(a)) === "v3", `runs ${await versionOf(a)}`);
    await checkForUpdate(a);

    // 5 (first half). Asked again, A presses Reload now; otherwise v3's worker takes over silently.
    const asked = await a
      .getByText(TEXT.updateReady, { exact: true })
      .waitFor({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    log(asked ? "A was asked to update after the reload; pressing Reload now" : "A was not asked again: v3's worker took over silently");
    if (asked) {
      await Promise.all([a.waitForEvent("load", { timeout: STEP_TIMEOUT }), a.getByRole("button", { name: TEXT.reloadNow }).click()]);
    }
    await markPage(a);
    await a.waitForTimeout(PAST_FALLBACK_MS);

    // 4. No false notice in A.
    check("A never shows the updated-in-another-tab notice", !(await sawElsewhere()) && !(await visible(a, TEXT.updatedElsewhere)));

    // 5. A runs v3 under v3's worker, which the 10 s fallback did not remove.
    check("A runs v3", (await versionOf(a)) === "v3", `runs ${await versionOf(a)}`);
    check("A was not reloaded again after the fallback window", await sameDocument(a));
    const sw = await a.evaluate(async () => {
      const regs = await navigator.serviceWorker.getRegistrations();
      const reg = regs[0];
      return {
        registrations: regs.length,
        controlled: !!navigator.serviceWorker.controller,
        active: reg?.active?.state ?? null,
        waiting: !!reg?.waiting,
      };
    });
    check(
      "the service worker is still registered and controls A",
      sw.registrations === 1 && sw.controlled && sw.active === "activated",
      JSON.stringify(sw),
    );
    // 5 (second half). The offline shell follows the version A runs. If Reload now activated the
    // worker that was waiting since before the reload (v2), v3's worker installs on the next
    // update check and takes over without asking A, which already runs v3.
    const firstShells = await precachedShells(a);
    log(`precached shells after the fallback window: ${JSON.stringify(firstShells)}`);
    let shells = firstShells;
    if (JSON.stringify(shells) !== '["v3"]') {
      await checkForUpdate(a);
      const deadline = Date.now() + FIRST_INSTALL_TIMEOUT;
      while (JSON.stringify(shells) !== '["v3"]' && Date.now() < deadline) {
        await a.waitForTimeout(500);
        shells = await precachedShells(a);
      }
    }
    check(
      "the offline shell is v3's",
      JSON.stringify(shells) === '["v3"]',
      `precached shells: ${JSON.stringify(firstShells)} then ${JSON.stringify(shells)}`,
    );
    check(
      "A is not asked again or reloaded while its offline shell catches up",
      !(await visible(a, TEXT.updateReady)) && (await sameDocument(a)),
    );

    // 6. B: told, text kept, never reloaded.
    await b
      .getByText(TEXT.updatedElsewhere, { exact: true })
      .waitFor({ timeout: STEP_TIMEOUT })
      .catch(() => undefined);
    check("B is told the app was updated in another tab", await visible(b, TEXT.updatedElsewhere));
    check("B is never reloaded", await sameDocument(b));
    check("B keeps its unsent text", (await box.inputValue()) === DRAFT);
    check("B still runs v1 until its person reloads", (await versionOf(b)) === "v1");

    mkdirSync(options.out, { recursive: true });
    await a.screenshot({ path: join(options.out, `${name}-tab-a.png`) });
    await b.screenshot({ path: join(options.out, `${name}-tab-b.png`) });
  } catch (error) {
    check("the run completes", false, error instanceof Error ? error.message : String(error));
  } finally {
    await context.close().catch(() => undefined);
    await stopWorker();
    rmSync(profile, { recursive: true, force: true });
  }
}

let code = 0;
try {
  for (const name of chosen) {
    try {
      await runIn(name);
    } catch (error) {
      console.error(`[${name}] cannot run:`, error);
      code = 2;
    }
  }
} finally {
  await stopWorker();
  rmSync(state, { recursive: true, force: true });
}
mkdirSync(options.out, { recursive: true });
writeFileSync(join(options.out, "results.json"), `${JSON.stringify({ entries, results }, null, 2)}\n`);
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(code || (failed.length ? 1 : 0));
