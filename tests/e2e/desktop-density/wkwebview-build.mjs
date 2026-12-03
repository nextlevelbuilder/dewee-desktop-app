// Prepares the macOS density test's own build: a copy of the built app (apps/desktop/dist)
// with density-probe.js loaded first in <head>, and a Tauri config overlay that embeds that
// copy instead of dist. The overlay is passed only to `tauri build --config` in the macOS
// density workflow, never to a shipped build.
//
// The copy is checked to differ from dist by the probe alone, and the check is kept as
// evidence (probe-build.json):
//   - the same files, plus density-probe.js;
//   - every file byte-identical except index.html;
//   - index.html gains one probe tag, before the start-up script's tag, and is otherwise
//     the same.
//
// Usage: node wkwebview-build.mjs <out dir>   (after `pnpm build` in apps/desktop)
// Prints the overlay's path. Exits 2 when the build cannot be prepared.

import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "../../../apps/desktop");
const PROBE = "density-probe.js";
const PROBE_TAG = `<script src="/${PROBE}"></script>`;
const START_UP_TAG = /<script src="\/assets\/early-preferences-[0-9a-f]{8}\.js"><\/script>/g;

function fail(message) {
  console.error(`The density test build cannot be prepared: ${message}`);
  process.exit(2);
}

const outArg = process.argv[2];
if (!outArg) fail("usage: node wkwebview-build.mjs <out dir>");
const out = resolve(outArg);

// The overlay replaces these two; anything else there needs this script updated first.
const config = JSON.parse(readFileSync(join(desktop, "src-tauri", "tauri.conf.json"), "utf8"));
if (config.build?.frontendDist !== "../dist" || config.build?.beforeBuildCommand !== "pnpm build") {
  fail(`expected build.frontendDist "../dist" and beforeBuildCommand "pnpm build", found ${JSON.stringify(config.build)}`);
}
const dist = join(desktop, "dist");
if (!existsSync(join(dist, "index.html"))) fail(`${dist} has no index.html; run \`pnpm build\` in apps/desktop first`);

const files = (dir) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => statSync(join(dir, name)).isFile())
    .map((name) => name.split("\\").join("/"))
    .sort();
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

// The copy.
const copy = join(out, "dist");
rmSync(copy, { recursive: true, force: true });
cpSync(dist, copy, { recursive: true });
if (existsSync(join(copy, PROBE))) fail(`dist already has a ${PROBE}`);
cpSync(join(here, PROBE), join(copy, PROBE));
const html = readFileSync(join(dist, "index.html"), "utf8");
const startUp = [...html.matchAll(START_UP_TAG)];
if (startUp.length !== 1) fail(`expected one start-up script tag in index.html, found ${startUp.length}`);
const at = startUp[0].index;
if (at > html.indexOf("</head>")) fail("the start-up script tag is not in <head>");
writeFileSync(join(copy, "index.html"), `${html.slice(0, at)}${PROBE_TAG}\n    ${html.slice(at)}`);

// The check.
const shipped = files(dist);
const built = files(copy);
const added = built.filter((name) => !shipped.includes(name));
const missing = shipped.filter((name) => !built.includes(name));
const changed = shipped.filter((name) => built.includes(name) && sha256(join(dist, name)) !== sha256(join(copy, name)));
const probed = readFileSync(join(copy, "index.html"), "utf8");
const tags = probed.split(PROBE_TAG).length - 1;
const restored = probed.replace(`${PROBE_TAG}\n    `, "");
const evidence = {
  files: shipped.length,
  added,
  missing,
  changed,
  probeTags: tags,
  probeBeforeStartUp: probed.indexOf(PROBE_TAG) < probed.search(START_UP_TAG),
  indexOtherwiseSame: restored === html,
  probeSha256: sha256(join(copy, PROBE)),
};
writeFileSync(join(out, "probe-build.json"), `${JSON.stringify(evidence, null, 2)}\n`);
if (
  added.length !== 1 ||
  added[0] !== PROBE ||
  missing.length !== 0 ||
  changed.length !== 1 ||
  changed[0] !== "index.html" ||
  tags !== 1 ||
  !evidence.probeBeforeStartUp ||
  !evidence.indexOtherwiseSame
) {
  fail(`the copy differs from dist by more than the probe: ${JSON.stringify(evidence)}`);
}

// The overlay: embed the copy, and skip the frontend build that would rebuild dist.
const overlay = join(out, "overlay.json");
writeFileSync(overlay, `${JSON.stringify({ build: { frontendDist: copy, beforeBuildCommand: null } }, null, 2)}\n`);
console.log(overlay);
