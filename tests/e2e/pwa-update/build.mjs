// Builds the web app three times (v1, v2, v3) for the update test. The builds differ only
// in one line the entry script gains, `globalThis.__deweeTestBuild = "<version>"`, which
// gives each one its own content hashes, precache manifest and service worker, as three
// deploys of a change would, and lets the test read which version a page runs.
//
// Usage: node build.mjs [--out <dir>]
// Each build is the demo build (VITE_DEWEE_DEMO=1), so the app opens without a sign-in.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { here, VERSIONS } from "./shared.mjs";

const { values: options } = parseArgs({ options: { out: { type: "string", default: resolve(here, "builds") } } });
const web = resolve(here, "../../../apps/web");
// The web app's own Vite, so the builds match `pnpm --filter @dewee/web build`.
const vite = await import(pathToFileURL(createRequire(join(web, "package.json")).resolve("vite")).href);

process.env.VITE_DEWEE_DEMO = "1";
for (const version of VERSIONS) {
  const outDir = join(options.out, version);
  await vite.build({
    root: web,
    configFile: join(web, "vite.config.ts"),
    mode: "production",
    logLevel: "warn",
    build: { outDir, emptyOutDir: true },
    plugins: [
      {
        name: "pwa-update-test:build-version",
        transform(code, id) {
          if (id.replaceAll("\\", "/").endsWith("/apps/web/src/main.tsx")) {
            return `${code}\nglobalThis.__deweeTestBuild = ${JSON.stringify(version)};\n`;
          }
        },
      },
    ],
  });
  const entry = /<script type="module"[^>]*src="\/(assets\/[^"]+)"/.exec(readFileSync(join(outDir, "index.html"), "utf8"))?.[1];
  console.log(`${version}: ${outDir} (entry ${entry})`);
}
