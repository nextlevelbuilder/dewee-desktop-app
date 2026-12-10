#!/usr/bin/env node
// Builds one channel's updater manifest (Tauri's static JSON format) from a published
// release's assets, and compares versions for the public-beta pointer. Used by the
// `updater-manifest` job in .github/workflows/release.yml; see docs/RELEASE-CHANNELS.md.
//
//   node updater-manifest.mjs manifest --assets assets.json --sigs DIR --version V --notes TEXT
//     assets.json: [{ "name": "...", "url": "https://github.com/.../releases/download/..." }]
//     DIR: the release's *.sig assets, downloaded under their asset names.
//     Prints the manifest; exits 1 when a platform's installer or signature is missing.
//   node updater-manifest.mjs newer A B
//     Exits 0 when version A is newer than B (semver, a release beats its prereleases).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The installer each platform updates from. macOS ships one universal app for both
 * architectures; Windows updates from the NSIS installer, never the MSI (beta and public-beta
 * ship NSIS only, so every channel uses the same kind); Linux updates only the AppImage.
 */
const PLATFORMS = [
  { keys: ["darwin-aarch64", "darwin-x86_64"], suffix: ".app.tar.gz", label: "macOS app archive (.app.tar.gz)" },
  { keys: ["windows-x86_64"], suffix: "-setup.exe", label: "Windows NSIS installer (-setup.exe)" },
  { keys: ["linux-x86_64"], suffix: ".AppImage", label: "Linux AppImage (.AppImage)" },
];

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function parse(version) {
  const m = SEMVER.exec(version);
  if (!m) throw new Error(`"${version}" is not a version`);
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] };
}

/** Negative, zero or positive as a is older than, equal to or newer than b. */
export function compareVersions(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (!x.pre.length || !y.pre.length) return (x.pre.length ? -1 : 0) - (y.pre.length ? -1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** The manifest for `version` from the release's assets, or the list of what is missing. */
export function buildManifest({ assets, readSignature, version, notes, now = new Date() }) {
  parse(version);
  const platforms = {};
  const missing = [];
  for (const { keys, suffix, label } of PLATFORMS) {
    const found = assets.filter((a) => a.name.endsWith(suffix));
    if (found.length !== 1) {
      missing.push(found.length ? `more than one ${label}: ${found.map((a) => a.name).join(", ")}` : `no ${label}`);
      continue;
    }
    const [asset] = found;
    if (!assets.some((a) => a.name === `${asset.name}.sig`)) {
      missing.push(`no signature for ${asset.name} (${asset.name}.sig)`);
      continue;
    }
    const signature = readSignature(`${asset.name}.sig`).trim();
    if (!signature) {
      missing.push(`an empty signature for ${asset.name}`);
      continue;
    }
    if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//.test(asset.url)) {
      missing.push(`a download address for ${asset.name} outside GitHub Releases`);
      continue;
    }
    for (const key of keys) platforms[key] = { signature, url: asset.url };
  }
  if (missing.length) return { missing };
  return { manifest: { version, notes, pub_date: now.toISOString(), platforms } };
}

function arg(args, name) {
  const i = args.indexOf(name);
  if (i < 0 || i + 1 >= args.length) throw new Error(`missing ${name}`);
  return args[i + 1];
}

function main([command, ...args]) {
  if (command === "newer") {
    return compareVersions(args[0], args[1]) > 0 ? 0 : 1;
  }
  if (command === "manifest") {
    const sigs = arg(args, "--sigs");
    const { manifest, missing } = buildManifest({
      assets: JSON.parse(readFileSync(arg(args, "--assets"), "utf8")),
      readSignature: (name) => readFileSync(join(sigs, name), "utf8"),
      version: arg(args, "--version"),
      notes: arg(args, "--notes"),
    });
    if (missing) {
      for (const m of missing) console.error(`::error::The updater manifest needs ${m}`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return 0;
  }
  console.error("usage: updater-manifest.mjs manifest|newer ...");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : error}`);
    process.exitCode = 2;
  }
}
