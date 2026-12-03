// Prepares the macOS density test's own build: a copy of the built app (apps/desktop/dist)
// with density-probe.js loaded first in <head>, and a Tauri config overlay that embeds that
// copy instead of dist. The overlay is passed only to `tauri build --config` in the macOS
// density workflow, never to a shipped build.
//
// Refused before anything is written:
//   - an output folder outside the temporary folder (os.tmpdir() or the runner's RUNNER_TEMP),
//     or inside this repository, so the app's own dist is never replaced;
//   - a probe that could change the page: it may not use storage (localStorage,
//     sessionStorage, indexedDB, cookies), and may only read the document root, through
//     `const root = document.documentElement` and the reads allowed in PROBE_ROOT_READS.
//
// The copy is checked to differ from dist by the probe alone, and the check is kept as
// evidence (probe-build.json):
//   - the same files, plus density-probe.js;
//   - every file byte-identical except index.html;
//   - index.html gains one probe tag, which is the first <script> in <head>, before the
//     start-up script's tag, and is otherwise the same.
//
// Usage: node wkwebview-build.mjs <out dir under the temporary folder>
//        (after `pnpm build` in apps/desktop)
// Prints the overlay's path. Exits 2 when the build cannot be prepared.

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const desktop = join(repo, "apps", "desktop");
const PROBE = "density-probe.js";
const PROBE_TAG = `<script src="/${PROBE}"></script>`;
const START_UP_TAG = /<script src="\/assets\/early-preferences-[0-9a-f]{8}\.js"><\/script>/g;
// The only things the probe may do with the document root: read these.
const PROBE_ROOT_READS = ["root.dataset.density ??", "root.dataset.theme ??", "getComputedStyle(root)"];
// Ways to change the page's state or reach the root other than through `root`.
const PROBE_FORBIDDEN = [
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bindexedDB\b/,
  /\bcookie\b/,
  /\bcookieStore\b/,
  /\bcaches\b/,
  /\bquerySelector(All)?\b/,
  /\bgetElements?By\w+/,
  /\b(parentNode|parentElement|ownerDocument|firstElementChild|lastElementChild|childNodes|children)\b/,
  /\bclosest\s*\(/,
  /\bdocument\s*\.\s*(write|writeln|open|all)\b/,
];

function fail(message) {
  console.error(`The density test build cannot be prepared: ${message}`);
  process.exit(2);
}
const inside = (path, folder) => {
  const rel = relative(folder, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
// The real path of a folder that may not exist yet: its nearest existing parent's, resolved.
const real = (path) => {
  let existing = path;
  while (!existsSync(existing)) existing = dirname(existing);
  return join(realpathSync(existing), relative(existing, path));
};

const outArg = process.argv[2];
if (!outArg) fail("usage: node wkwebview-build.mjs <out dir under the temporary folder>");
const out = real(resolve(outArg));
const temporary = [tmpdir(), process.env.RUNNER_TEMP].filter(Boolean).map((folder) => real(resolve(folder)));
if (inside(out, real(repo))) fail(`the output folder ${out} is inside the repository; use a temporary folder`);
if (!temporary.some((folder) => inside(out, folder) && out !== folder)) {
  fail(`the output folder ${out} is not under a temporary folder (${temporary.join(", ")})`);
}

// The probe may only read the page.
const probeSource = readFileSync(join(here, PROBE), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const forbidden = PROBE_FORBIDDEN.filter((pattern) => pattern.test(probeSource)).map(String);
if (forbidden.length > 0) fail(`${PROBE} uses ${forbidden.join(", ")}`);
const rootAliases = probeSource.match(/\bdocumentElement\b/g) ?? [];
if (rootAliases.length !== 1 || !probeSource.includes("const root = document.documentElement;")) {
  fail(`${PROBE} must reach the document root once, as \`const root = document.documentElement;\``);
}
const rootUses = (probeSource.match(/\broot\b/g) ?? []).length;
const allowedUses = PROBE_ROOT_READS.reduce((sum, read) => sum + probeSource.split(read).length - 1, 0);
if (rootUses !== allowedUses + 1) {
  fail(`${PROBE} uses the document root other than by reading ${PROBE_ROOT_READS.join(", ")}`);
}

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
const head = (page) => page.slice(0, page.search(/<\/head>/i));

// The copy.
const copy = join(out, "dist");
mkdirSync(out, { recursive: true });
rmSync(copy, { recursive: true, force: true });
cpSync(dist, copy, { recursive: true });
if (existsSync(join(copy, PROBE))) fail(`dist already has a ${PROBE}`);
cpSync(join(here, PROBE), join(copy, PROBE));
const html = readFileSync(join(dist, "index.html"), "utf8");
const startUp = [...html.matchAll(START_UP_TAG)];
if (startUp.length !== 1) fail(`expected one start-up script tag in index.html, found ${startUp.length}`);
const at = startUp[0].index;
if (at > html.search(/<\/head>/i)) fail("the start-up script tag is not in <head>");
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
  probeFirstScriptInHead: head(probed).search(/<script\b/i) === head(probed).indexOf(PROBE_TAG) && head(probed).includes(PROBE_TAG),
  probeBeforeStartUp: probed.indexOf(PROBE_TAG) < probed.search(START_UP_TAG),
  indexOtherwiseSame: restored === html,
  probeReadOnly: true,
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
  !evidence.probeFirstScriptInHead ||
  !evidence.probeBeforeStartUp ||
  !evidence.indexOtherwiseSame
) {
  fail(`the copy differs from dist by more than the probe: ${JSON.stringify(evidence)}`);
}

// The overlay: embed the copy, and skip the frontend build that would rebuild dist.
const overlay = join(out, "overlay.json");
writeFileSync(overlay, `${JSON.stringify({ build: { frontendDist: copy, beforeBuildCommand: null } }, null, 2)}\n`);
console.log(overlay);
