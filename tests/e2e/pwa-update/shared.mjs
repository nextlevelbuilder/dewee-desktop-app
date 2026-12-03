import { readFileSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
/** Three deploys for the case, and a fourth to check that A still takes the next update. */
export const VERSIONS = ["v1", "v2", "v3", "v4"];

/**
 * The 10 s window after Reload now in which the new worker must take control, or the page
 * reloads from the network (`ACTIVATION_TIMEOUT_MS` in apps/web/src/pwa.ts), read from the
 * app's source so the run's wait follows it.
 */
export function activationTimeoutMs() {
  const source = readFileSync(join(here, "../../../apps/web/src/pwa.ts"), "utf8");
  const value = /const ACTIVATION_TIMEOUT_MS = ([\d_]+);/.exec(source)?.[1];
  if (!value) throw new Error("ACTIVATION_TIMEOUT_MS not found in apps/web/src/pwa.ts");
  return Number(value.replaceAll("_", ""));
}

/** The entry script a build's page loads (`assets/index-<hash>.js`), which names the version a page runs. */
export function entryOf(buildDir) {
  const entry = /<script type="module"[^>]*src="\/(assets\/[^"]+)"/.exec(readFileSync(join(buildDir, "index.html"), "utf8"))?.[1];
  if (!entry) throw new Error(`No entry script in ${buildDir}/index.html`);
  return entry;
}

/**
 * A folder given on the command line, as an absolute path. On Windows a Git Bash path such
 * as `/d/Temp/x` is turned into `D:\Temp\x`: with MSYS_NO_PATHCONV=1 the shell passes it
 * unchanged, and Node would read it as `\d\Temp\x` on the current drive. Any other
 * absolute path without a drive is refused, since its drive is a guess.
 */
export function localPath(value, platform = process.platform) {
  if (platform !== "win32") return resolve(value);
  const msys = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(value);
  if (msys) return win32.resolve(`${msys[1].toUpperCase()}:\\`, msys[2] ?? "");
  if (/^[\\/](?![\\/])/.test(value)) {
    throw new Error(`${value} has no drive; give it as D:\\... or /d/...`);
  }
  return win32.resolve(value);
}
