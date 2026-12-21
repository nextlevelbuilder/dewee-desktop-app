// Fails when a built frontend contains the test catalog. Every test catalog fixture (the test
// catalog id, every test key id and every fixture file) carries the plain-text marker below,
// so this catches the fixture however it was imported. Runs after every CI and release build
// of a frontend, on Linux, macOS and Windows runners.
//
// Usage: node .github/scripts/check-no-test-catalog.mjs <build output directory>...
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MARKER = Buffer.from(["TEST", "ONLY"].join("-"));

const dirs = process.argv.slice(2);
if (dirs.length === 0) {
  console.error("usage: check-no-test-catalog.mjs <build output directory>...");
  process.exit(2);
}

let checked = 0;
const leaks = [];

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.isFile()) {
      checked++;
      if (readFileSync(path).includes(MARKER)) leaks.push(path);
    }
  }
}

for (const dir of dirs) {
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  // A missing build output fails closed: there is nothing to vouch for.
  if (!isDir) {
    console.error(`::error::${dir} is not a build output directory`);
    process.exit(2);
  }
  walk(dir);
}

if (checked === 0) {
  console.error(`::error::no built files under ${dirs.join(", ")}`);
  process.exit(2);
}
if (leaks.length > 0) {
  for (const path of leaks) console.error(`::error file=${path}::this build contains the test catalog fixture`);
  process.exit(1);
}
console.log(`No test catalog in ${checked} built files under ${dirs.join(", ")}.`);
