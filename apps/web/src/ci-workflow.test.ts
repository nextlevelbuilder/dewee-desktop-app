import { describe, expect, it } from "vitest";
import workflow from "../../../.github/workflows/ci.yml?raw";

/** The path globs under one `paths-filter` filter (`js:`, `rust:` …). */
function filter(name: string): string[] {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `${name}:` && /^ {12}\S/.test(line));
  if (start < 0) return [];
  const globs: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {12}\S/.test(line) || !/^ {14}/.test(line)) break;
    const glob = /^ {14}- '([^']+)'/.exec(line)?.[1];
    if (glob) globs.push(glob);
  }
  return globs;
}

/** The pattern that makes a change run every package. */
function shared(): RegExp {
  const raw = /SHARED='([^']+)'/.exec(workflow)?.[1];
  return new RegExp(raw ?? "$^");
}

describe("CI workflow", () => {
  it("tests a change to the shared contracts alone, in every package and the desktop host", () => {
    expect(filter("js")).toContain("contracts/**");
    expect(filter("rust")).toContain("contracts/**");
    for (const path of ["contracts/app-view/proxy.html", "contracts/app-view/vectors.json", "contracts/app-view/README.md"]) {
      expect([path, shared().test(path)]).toEqual([path, true]);
    }
    // A change inside one package still runs only that package and its dependents.
    expect(shared().test("packages/core/src/app-view.ts")).toBe(false);
  });

  it("checks the built service worker after the web build", () => {
    const build = workflow.indexOf("run: pnpm --filter @dewee/web build");
    const check = workflow.indexOf("run: pnpm --filter @dewee/web check:sw");
    expect(build).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(build);
  });
});
