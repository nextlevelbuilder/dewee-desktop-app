// Builds the web app four times (v1 to v4) for the update test. The builds differ only
// in one line the entry script gains, `globalThis.__deweeTestBuild = "<version>"`, which
// gives each one its own content hashes, precache manifest and service worker, as four
// deploys of a change would, and lets the test read which version a page runs.
//
// Usage: node build.mjs [--out <dir>]
// Each build is the demo build (VITE_DEWEE_DEMO=1), so the app opens without a sign-in.

import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { entryOf, here, localPath, VERSIONS } from "./shared.mjs";

const { values: options } = parseArgs({ options: { out: { type: "string", default: resolve(here, "builds") } } });
// Resolved here, not by the shell, so a Git Bash path cannot land elsewhere. A refused
// folder exits 2 with one line, as in run.mjs.
let out;
try {
  out = localPath(options.out);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}
const web = resolve(here, "../../../apps/web");
// The web app's own Vite, so the builds match `pnpm --filter @dewee/web build`.
const vite = await import(pathToFileURL(createRequire(join(web, "package.json")).resolve("vite")).href);

process.env.VITE_DEWEE_DEMO = "1";
for (const version of VERSIONS) {
  const outDir = join(out, version);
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
  console.log(`${version}: ${outDir} (entry ${entryOf(outDir)})`);
}
