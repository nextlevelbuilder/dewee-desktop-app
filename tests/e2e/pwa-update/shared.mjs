import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const VERSIONS = ["v1", "v2", "v3"];

/** The entry script a build's page loads (`assets/index-<hash>.js`), which names the version a page runs. */
export function entryOf(buildDir) {
  const entry = /<script type="module"[^>]*src="\/(assets\/[^"]+)"/.exec(readFileSync(join(buildDir, "index.html"), "utf8"))?.[1];
  if (!entry) throw new Error(`No entry script in ${buildDir}/index.html`);
  return entry;
}
