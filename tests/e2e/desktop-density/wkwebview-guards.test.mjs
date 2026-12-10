// The macOS density test's guards: the static check on density-probe.js (probe-guard.mjs)
// and where the run may delete Dewee's data (run-mode.mjs).
// Run with: node --test tests/e2e/desktop-density/wkwebview-guards.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { probeProblems } from "./probe-guard.mjs";
import { runMode } from "./run-mode.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const probe = readFileSync(join(here, "density-probe.js"), "utf8");
const ANCHOR = "const launch = {};";

test("the probe as it is passes the guard", () => {
  assert.ok(probe.includes(ANCHOR));
  assert.deepEqual(probeProblems(probe), []);
});

// Each one, put into the probe, writes to the page; the first nine were found in review.
const WRITES = {
  "localStorage.setItem": 'localStorage.setItem("dewee.density", "compact");',
  "a write to the root's dataset": 'root.dataset.density = "compact";',
  "a <style> element in markup": 'document.body.insertAdjacentHTML("beforeend", "<style>:root{--space-row-y:5px}</style>");',
  "a <style> element appended to <head>":
    'const s = document.createElement("style"); s.textContent = "html{--space-row-y:5px}"; document.head.append(s);',
  insertRule: 'document.styleSheets[0]?.insertRule("html{--space-row-y:5px}");',
  "document.lastChild's dataset": 'document.lastChild.dataset.density = "compact";',
  "scrollingElement.setAttribute": 'document.scrollingElement.setAttribute("data-density", "compact");',
  "storage through a joined name": 'window["local" + "Storage"].setItem("dewee.density", "compact");',
  "body.setAttribute": 'document.body.setAttribute("data-density", "compact");',
  "storage through globalThis and a variable": 'const k = "local" + "Stor" + "age"; globalThis[k].clear();',
  "a computed name on document": 'document["last" + "Child"].dataset.density = "compact";',
  "a constructed style sheet": 'const sheet = new CSSStyleSheet(); sheet.replaceSync("html{--space-row-y:5px}");',
  "body's class list": 'document.body.classList.add("compact");',
  "a style property on body": 'document.body.style.setProperty("--space-row-y", "5px");',
  "an element other than the probe's": 'const link = document.createElement("link");',
  "an append to the probe's label of a node from elsewhere": "label.append(document.body);",
  "a property set on an unknown object": "launch.body = density(); history.scrollRestoration = 'manual';",
  "Object.assign onto the body's dataset": 'Object.assign(document.body.dataset, { density: "compact" });',
  "the cookie": 'document["coo" + "kie"] = "x=1";',
};

for (const [name, write] of Object.entries(WRITES)) {
  test(`the guard refuses ${name}`, () => {
    const mutant = probe.replace(ANCHOR, `${ANCHOR}\n  ${write}`);
    assert.notEqual(mutant, probe);
    assert.notDeepEqual(probeProblems(mutant), [], `the guard let this through: ${write}`);
  });
}

test("a comment that names a write is not refused", () => {
  const commented = probe.replace(ANCHOR, `${ANCHOR}\n  // never: localStorage.setItem, document.body.setAttribute`);
  assert.deepEqual(probeProblems(commented), []);
});

test("DEWEE_E2E_OWN_MACHINE=1 backs up even where CI is set", () => {
  assert.equal(runMode({ DEWEE_E2E_OWN_MACHINE: "1" }), "own-machine");
  assert.equal(runMode({ DEWEE_E2E_OWN_MACHINE: "1", CI: "1" }), "own-machine");
  assert.equal(runMode({ DEWEE_E2E_OWN_MACHINE: "1", CI: "true", GITHUB_ACTIONS: "true" }), "own-machine");
});

test("only a GitHub Actions runner deletes the data", () => {
  assert.equal(runMode({ CI: "true", GITHUB_ACTIONS: "true" }), "runner");
});

test("anywhere else the run refuses to start, CI or not", () => {
  assert.equal(runMode({}), null);
  assert.equal(runMode({ CI: "1" }), null);
  assert.equal(runMode({ CI: "true" }), null);
  assert.equal(runMode({ DEWEE_E2E_OWN_MACHINE: "true", CI: "1" }), null);
});
