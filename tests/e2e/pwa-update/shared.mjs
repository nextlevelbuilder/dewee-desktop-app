import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
