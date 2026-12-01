// Writes the release version into the desktop package and its Rust crate so the
// installers carry it. Runs on every release runner (Linux, macOS, Windows).
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
  console.error(`Invalid version: ${version ?? "(missing)"}`);
  process.exit(1);
}

const pkgPath = "apps/desktop/package.json";
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
pkg.version = version;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

// Only the first `version = "..."` line, which belongs to [package].
const cargoPath = "apps/desktop/src-tauri/Cargo.toml";
const cargo = readFileSync(cargoPath, "utf8");
const stamped = cargo.replace(/^version = ".*"$/m, `version = "${version}"`);
if (stamped === cargo && !cargo.includes(`version = "${version}"`)) {
  console.error(`No package version line found in ${cargoPath}`);
  process.exit(1);
}
writeFileSync(cargoPath, stamped);
console.log(`Stamped desktop version ${version}`);
