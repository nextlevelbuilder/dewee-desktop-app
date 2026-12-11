// Density test for Dewee Desktop in its real WebKitGTK WebView (Linux): the same five
// checks as `run.mjs` (WebView2), driven over W3C WebDriver (tauri-driver, with
// WebKitWebDriver underneath) instead of CDP.
//
//   1. A new device starts Comfortable: the control says so, and the spacing tokens are
//      the Comfortable ones.
//   2. The keyboard switches to Compact (arrow key on the radio group): the document and
//      its spacing tokens follow, with reduced motion and with the dark theme too. WebDriver
//      cannot emulate media, so the run sets them where the app reads them: reduced motion
//      in the GTK settings (`gtk-enable-animations=false`), and dark in the desktop's color
//      scheme (`org.gnome.desktop.interface color-scheme`), which the desktop portal
//      publishes and the window takes its starting theme from (tao asks the portal, and its
//      answer overrides `gtk-application-prefer-dark-theme`, which is set too for desktops
//      without a portal). The check asserts the page sees both.
//   3. Compact is kept on the device across a relaunch of the app (same data folders).
//   4. The kept density is on the document root before anything is painted. WebDriver
//      cannot run a script before the page's own, so the probe replays the shipped
//      document: it fetches the page's HTML, attaches its observers to the document, then
//      writes the HTML into it. It records the root when the parser inserts <body>, in the
//      first animation frame that has a body (frame callbacks run before that frame is
//      painted, and a frame without a body paints nothing of the page), and at
//      DOMContentLoaded. The start-up script from `early-preferences.ts` runs in <head>, so
//      it must have set the density before all three.
//   5. Back to Comfortable restores the Comfortable tokens.
//
// Usage: node webkit.mjs --app <path to dewee-desktop> [--out <dir>] [--driver tauri-driver]
// Run with DISPLAY set to an X server, under its own session bus (`dbus-run-session`), with
// DEWEE_E2E_OWN_SESSION=1 outside CI. The app's data, GTK settings and desktop settings go to
// fresh XDG folders under --out, so each run is a new device.
// Exits 0 when every check passes, 1 when one fails, 2 when the run cannot start.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    app: { type: "string", default: resolve(here, "../../../apps/desktop/src-tauri/target/debug/dewee-desktop") },
    out: { type: "string", default: resolve(here, "out-webkit") },
    driver: { type: "string", default: "tauri-driver" },
  },
});

// packages/ui/src/tokens.css: the row padding token in each density.
const ROW_Y = { comfortable: "8px", compact: "5px" };
// packages/app-core/src/screens/settings/messages.ts, in either language the runner may pick.
const COMFORTABLE = ["Comfortable", "Thoải mái"];
const COMPACT = ["Compact", "Thu gọn"];
const DRIVER = "http://127.0.0.1:4444";
const ELEMENT = "element-6066-11e4-a52f-4a3c4b2c8fa1";
// W3C WebDriver key codes ("Keyboard actions"), written as escapes so they stay visible.
const KEYS = { ArrowLeft: "\uE012", ArrowRight: "\uE014" };

if (process.platform !== "linux") {
  console.error("This density test drives WebKitGTK and runs on Linux only (run.mjs covers WebView2).");
  process.exit(2);
}
// The run changes desktop settings on its session bus. On CI that bus is the run's own;
// elsewhere it could be the user's, so the run only goes ahead when asked to. Refused here,
// before anything is wiped or started.
if (!process.env.CI && process.env.DEWEE_E2E_OWN_SESSION !== "1") {
  console.error(
    "This test changes desktop settings on its session bus. Run it under its own bus " +
      "(dbus-run-session) and set DEWEE_E2E_OWN_SESSION=1, as CI does.",
  );
  process.exit(2);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
}

// A new device: fresh data, config and cache folders, with the GTK settings for check 2.
const device = join(options.out, "device");
rmSync(device, { recursive: true, force: true });
for (const name of ["data", "config", "cache"]) mkdirSync(join(device, name), { recursive: true });
mkdirSync(join(device, "config", "gtk-3.0"), { recursive: true });
writeFileSync(
  join(device, "config", "gtk-3.0", "settings.ini"),
  "[Settings]\ngtk-application-prefer-dark-theme=1\ngtk-enable-animations=false\n",
);
const env = {
  ...process.env,
  XDG_DATA_HOME: join(device, "data"),
  XDG_CONFIG_HOME: join(device, "config"),
  XDG_CACHE_HOME: join(device, "cache"),
};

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

/**
 * Asks for the dark color scheme where the desktop portal reads it, and returns what the
 * portal then answers (`org.freedesktop.appearance` `color-scheme`; 1 is dark), for the
 * evidence. Runs with the session's own folders, where the bus's settings service keeps them.
 */
function preferDark() {
  // The bus starts its settings service (dconf) and the portal on demand, with its own
  // environment: point that at the device's folders first, so the setting is written under
  // --out, never to the user's own settings.
  execFileSync("dbus-update-activation-environment", [`XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME}`]);
  execFileSync("gsettings", ["set", "org.gnome.desktop.interface", "color-scheme", "prefer-dark"], { env });
  try {
    return execFileSync(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.portal.Desktop",
        "--object-path",
        "/org/freedesktop/portal/desktop",
        "--method",
        "org.freedesktop.portal.Settings.Read",
        "org.freedesktop.appearance",
        "color-scheme",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env },
    ).trim();
  } catch (error) {
    return `no portal answer: ${String(error.stderr ?? error.message).trim()}`;
  }
}

function running() {
  try {
    // Anchored at the start of the command line: the test's own command line names the app
    // too (`--app <path>`), and must not count.
    execFileSync("pgrep", ["-f", `^${options.app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`]);
    return true;
  } catch {
    return false;
  }
}

const label = (names) => names.map((name) => `normalize-space()='${name}'`).join(" or ");

/** Starts the app through the driver and returns a small handle on its page. */
async function launch(run) {
  const { sessionId } = await wd("POST", "/session", {
    capabilities: { alwaysMatch: { "tauri:options": { application: options.app } } },
  });
  const base = `/session/${sessionId}`;
  const page = {
    run: (script, args = []) => wd("POST", `${base}/execute/sync`, { script, args }),
    runAsync: (script, args = []) => wd("POST", `${base}/execute/async`, { script, args }),
    /**
     * Waits for an element, then evaluates `expression` on it as `el`. WebKitWebDriver does
     * not turn element references passed as script arguments back into elements, so the
     * script finds the element itself, by the same XPath.
     */
    async on(xpath, expression, ms = 10_000) {
      await page.find(xpath, ms);
      return page.run(
        `const el = document.evaluate(arguments[0], document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        if (!el) throw new Error("no element at " + arguments[0]);
        return ${expression};`,
        [xpath],
      );
    },
    async find(xpath, ms = 60_000) {
      const until = Date.now() + ms;
      for (;;) {
        try {
          const found = await wd("POST", `${base}/element`, { using: "xpath", value: xpath });
          // The W3C key, or the older one some drivers still send.
          const id = found[ELEMENT] ?? found.ELEMENT ?? Object.values(found)[0];
          if (typeof id === "string") return { [ELEMENT]: id, ELEMENT: id };
          throw new Error(`no element id in ${JSON.stringify(found)}`);
        } catch (error) {
          if (Date.now() > until) {
            await page.screenshot(`not-found-${run}`);
            throw new Error(`${xpath} not found: ${error.message}`);
          }
          await sleep(500);
        }
      }
    },
    async press(key) {
      await wd("POST", `${base}/actions`, {
        actions: [
          {
            type: "key",
            id: "keyboard",
            actions: [
              { type: "keyDown", value: key },
              { type: "keyUp", value: key },
            ],
          },
        ],
      });
      await wd("DELETE", `${base}/actions`).catch(() => {});
    },
    async screenshot(name) {
      const png = await wd("GET", `${base}/screenshot`).catch(() => null);
      if (png) writeFileSync(join(options.out, `${name}.png`), Buffer.from(png, "base64"));
    },
    /** Closes the window as its close button does, so WebKit writes its storage, and waits for the app to end. */
    async quit() {
      await wd("DELETE", `${base}/window`).catch(() => {});
      for (let i = 0; i < 40 && running(); i += 1) await sleep(500);
      const ended = !running();
      await wd("DELETE", base).catch(() => {});
      if (!ended) throw new Error("The app did not end when its window closed.");
      await sleep(1000);
    },
  };
  // The main page, once its app shell is up.
  await page.find("//a[@href='#/settings']");
  return page;
}

const radio = (names) => `//label[${label(names)}]/input[@type='radio']`;

async function openSettings(page) {
  await page.on("//a[@href='#/settings']", "el.click()");
  await page.find(radio(COMFORTABLE), 30_000);
}

const checked = async (page, names) => page.on(radio(names), "el.checked");

/** Focuses a radio (they are visually hidden, as a keyboard user reaches them) and presses a key. */
async function arrow(page, names, key) {
  const before = (await densityOf(page)).density;
  await page.on(radio(names), "el.focus()");
  await page.press(KEYS[key]);
  // Until the density changes, at most 5 s; the checks then say what was seen.
  for (let waited = 0; waited < 5000 && (await densityOf(page)).density === before; waited += 100) {
    await sleep(100);
  }
}

const densityOf = (page) =>
  page.run(`return {
    density: document.documentElement.dataset.density ?? "unset",
    rowY: getComputedStyle(document.documentElement).getPropertyValue("--space-row-y").trim(),
  };`);

// Replays the shipped document with observers attached first (see check 4 above).
const PROBE = `
  const done = arguments[arguments.length - 1];
  const root = () => document.documentElement?.dataset.density ?? "unset";
  const seen = {};
  fetch(location.href.split("#")[0])
    .then((response) => response.text())
    .then((html) => {
      // Answers once all three readings are in, or after 10 s with what is there.
      const finish = () => {
        if ("body" in seen && "firstFrame" in seen && "domContentLoaded" in seen) done(seen);
      };
      setTimeout(() => done(seen), 10_000);
      document.open();
      new MutationObserver((_, observer) => {
        if (!document.body) return;
        seen.body = root();
        observer.disconnect();
        finish();
      }).observe(document, { childList: true, subtree: true });
      const frame = () => {
        if (document.body) {
          seen.firstFrame = root();
          finish();
        } else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      document.addEventListener("DOMContentLoaded", () => {
        seen.domContentLoaded = root();
        finish();
      });
      document.write(html);
      document.close();
    })
    .catch((error) => done({ error: String(error) }));
`;

async function main() {
  mkdirSync(options.out, { recursive: true });
  if (running()) throw new Error("A Dewee app is already running and would take over this launch. Quit it first.");
  const colorScheme = preferDark();
  // Where the setting landed: dconf writes it under the device's config folder when the
  // isolation holds.
  const dconf = `device/config/dconf/user ${existsSync(join(device, "config", "dconf", "user")) ? "exists" : "is missing"}`;
  writeFileSync(join(options.out, "color-scheme.txt"), `${colorScheme}\n${dconf}\n`);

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
  await arrow(page, COMFORTABLE, "ArrowRight");
  seen = await densityOf(page);
  const media = await page.run(`return {
    theme: document.documentElement.dataset.theme ?? "unset",
    // How light the page's paper colour (--paper) is when painted, 0 to 1: the dark theme's
    // is near black, the light theme's near white. Painted on a canvas, so it does not
    // matter how the engine writes the colour (the shipped CSS stores it as lab()).
    paper: getComputedStyle(document.documentElement).getPropertyValue("--paper").trim(),
    paperLightness: (() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d");
      // White underneath, so a transparent --paper reads as light rather than as the
      // canvas's transparent black.
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, 1, 1);
      context.fillStyle = "#ff00ff";
      context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--paper").trim();
      // The colour could not be read: report it rather than paint magenta.
      if (context.fillStyle === "#ff00ff") return null;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return Math.round(((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255) * 1000) / 1000;
    })(),
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
  };`);
  await page.screenshot("compact");
  check(
    "2. the arrow key switches to Compact, and the tokens follow (reduced motion, dark)",
    (await checked(page, COMPACT)) &&
      seen.density === "compact" &&
      seen.rowY === ROW_Y.compact &&
      media.theme === "dark" &&
      typeof media.paperLightness === "number" &&
      media.paperLightness < 0.2 &&
      media.reducedMotion,
    `${JSON.stringify(seen)}, ${JSON.stringify(media)}; portal color-scheme ${colorScheme}; ${dconf}`,
  );
  await page.quit();

  // 3. A relaunch on the same device.
  page = await launch("relaunch");
  const atLaunch = await densityOf(page);
  await openSettings(page);
  check(
    "3. Compact is kept across a relaunch",
    atLaunch.density === "compact" && atLaunch.rowY === ROW_Y.compact && (await checked(page, COMPACT)),
    JSON.stringify(atLaunch),
  );

  // 5. Back to Comfortable, with the keyboard again (before the probe replaces the page).
  await arrow(page, COMPACT, "ArrowLeft");
  seen = await densityOf(page);
  check(
    "5. Comfortable restores its tokens",
    (await checked(page, COMFORTABLE)) && seen.density === "comfortable" && seen.rowY === ROW_Y.comfortable,
    JSON.stringify(seen),
  );
  // Compact again, kept for the probe.
  await arrow(page, COMFORTABLE, "ArrowRight");
  const kept = (await densityOf(page)).density;

  // 4. The shipped document, replayed with the probe.
  const probe = await page.runAsync(PROBE);
  check(
    "4. the kept density is on the root at <body>, in the first frame and at DOMContentLoaded",
    kept === "compact" && probe.body === "compact" && probe.firstFrame === "compact" && probe.domContentLoaded === "compact",
    `kept ${kept}; ${JSON.stringify(probe)}`,
  );
  await page.quit();
}

let status = 0;
const driverLog = [];
const driver = spawn(options.driver, [], { stdio: ["ignore", "pipe", "pipe"], env });
driver.stdout.on("data", (chunk) => driverLog.push(chunk));
driver.stderr.on("data", (chunk) => driverLog.push(chunk));
// A driver that cannot start (not installed, not executable) is reported, not thrown.
let driverError;
driver.on("error", (error) => {
  driverError = error;
});
try {
  for (let i = 0; i < 40; i += 1) {
    if (driverError) throw new Error(`${options.driver} did not start: ${driverError.message}`);
    if (
      await fetch(`${DRIVER}/status`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await sleep(500);
  }
  await main();
  status = results.length === 5 && results.every((r) => r.pass) ? 0 : 1;
} catch (error) {
  console.error(`The density test could not run: ${error instanceof Error ? error.message : error}`);
  status = 2;
} finally {
  driver.kill();
  writeFileSync(join(options.out, "tauri-driver.log"), Buffer.concat(driverLog));
  writeFileSync(join(options.out, "results.json"), JSON.stringify({ results, status }, null, 2));
}
process.exit(status);
