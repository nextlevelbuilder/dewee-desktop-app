import { describe, expect, it } from "vitest";
import ciWorkflow from "../../../.github/workflows/ci.yml?raw";
import workflow from "../../../.github/workflows/release.yml?raw";

/** The text of one top-level job (`  name:` up to the next job), or "" when it is missing. */
function job(name: string, text = workflow): string {
  const lines = text.split(/\r?\n/);
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) return "";
  const end = lines.findIndex((line, i) => i > start && /^ {2}[a-z][a-z0-9-]*:$/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

/** The steps of a job, each as its text from `- ` to the next step. */
function steps(text: string): string[] {
  return text.split(/\r?\n(?= {6}- )/).slice(1);
}

describe("web release workflow", () => {
  it("deploys chat.dewee.sh only after the stable release is published, from main, with the published bundle", () => {
    const production = job("web-production");
    expect(production).toMatch(/needs: \[version, publish\]/);
    expect(production).toMatch(
      /if: needs\.version\.outputs\.channel == 'stable' && github\.ref == 'refs\/heads\/main' && needs\.publish\.result == 'success'/,
    );
    expect(production).toContain('gh release download "$TAG"');
    expect(production).toContain("wrangler deploy --env production");
    // Nothing else deploys production, in particular not the job that runs before publishing.
    expect(workflow.match(/wrangler deploy --env production/g)).toHaveLength(1);
    expect(job("web")).not.toContain("--env production");
  });

  it("serves staging a build without demo data, built after the demo bundle is attached", () => {
    const web = steps(job("web"));
    const deploy = web.findIndex((s) => s.includes("wrangler deploy --env staging"));
    expect(deploy).toBeGreaterThan(0);
    const before = web.slice(0, deploy);
    const lastBuild = before.findLast((s) => s.includes("pnpm --filter @dewee/web build"));
    expect(lastBuild).toContain('VITE_DEWEE_DEMO: ""');
    expect(lastBuild).toContain("needs.version.outputs.channel == 'beta'");
    // The attached release bundle is uploaded before staging's rebuild replaces dist.
    const attach = web.findIndex((s) => s.includes("gh release upload"));
    expect(attach).toBeLessThan(web.indexOf(lastBuild ?? ""));
  });
});

const TEST_CATALOG_FLAG = "VITE_DEWEE_TEST_CATALOG";
const TEST_CATALOG_CHECK = "node .github/scripts/check-no-test-catalog.mjs";

/** The top-level job names of a workflow. */
function jobNames(text: string): string[] {
  return [...text.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)].map((m) => m[1]!);
}

/** A step's lines without comments, so a comment never counts as a command or a setting. */
function code(step: string): string {
  return step
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

/** The `NAME: value` entries of a step's own `env:` block (not `with:` or any other block). */
function stepEnv(step: string): Map<string, string> {
  const lines = code(step).split("\n");
  const start = lines.findIndex((line) => /^ {8}env:\s*$/.test(line));
  const env = new Map<string, string>();
  if (start < 0) return env;
  for (const line of lines.slice(start + 1)) {
    const entry = /^ {10}([A-Za-z_][A-Za-z0-9_]*):(.*)$/.exec(line);
    if (!entry) break;
    env.set(entry[1]!, entry[2]!.trim());
  }
  return env;
}

/** Whether a step builds a frontend: a package-manager build, a Vite or Tauri build, or the Tauri action. */
function buildsFrontend(step: string): boolean {
  const text = code(step);
  return (
    /uses:\s*tauri-apps\/tauri-action@/.test(text) ||
    /\b(?:pnpm|npm|npx|yarn)\b[^\n]*\bbuild\b/.test(text) ||
    /\b(?:vite|tauri)\s+build\b/.test(text)
  );
}

/**
 * Where a release workflow could ship the test catalog: a mention of the flag other than an
 * explicit empty value; a frontend build whose own `env:` block does not set the release
 * version; a frontend build not followed at once by the build-output check.
 */
function testCatalogReleaseViolations(text: string): string[] {
  const violations: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.includes(TEST_CATALOG_FLAG) && !new RegExp(`^\\s*${TEST_CATALOG_FLAG}:\\s*(""|'')\\s*(#.*)?$`).test(line)) {
      violations.push(`sets ${TEST_CATALOG_FLAG}: ${line.trim()}`);
    }
  }
  let builds = 0;
  for (const name of jobNames(text)) {
    const all = steps(job(name, text));
    all.forEach((step, i) => {
      if (!buildsFrontend(step)) return;
      builds++;
      const title = `${name}: ${step.split(/\r?\n/)[0]!.trim()}`;
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
      if (stepEnv(step).get("VITE_APP_VERSION") !== "${{ needs.version.outputs.version }}")
        violations.push(`${title} does not set VITE_APP_VERSION`);
      if (!code(all[i + 1] ?? "").includes(TEST_CATALOG_CHECK)) violations.push(`${title} is not followed by the test catalog check`);
    });
  }
  if (builds === 0) violations.push("no frontend build step found");
  return violations;
}

describe("test catalog in release builds", () => {
  it("no beta or stable build configuration enables the test catalog, and every build is checked", () => {
    expect(testCatalogReleaseViolations(workflow)).toEqual([]);
  });

  it("checks the web build in CI after building it, and runs the guard on every PR", () => {
    const js = steps(job("js", ciWorkflow));
    const build = js.findIndex((step) => /pnpm --filter @dewee\/web build/.test(code(step)));
    expect(build).toBeGreaterThan(0);
    expect(code(js[build + 1] ?? "")).toContain(`${TEST_CATALOG_CHECK} apps/web/dist`);
    const guard = js.find((step) => code(step).includes("test-catalog-guard.test.ts"));
    expect(guard).toBeDefined();
    expect(guard).not.toMatch(/^\s+if:/m);
  });

  const release = (env: string[], next = `      - name: Check\n        run: ${TEST_CATALOG_CHECK} apps/web/dist`) =>
    ["jobs:", "  web:", "    steps:", "      - name: Build", ...env, "        run: pnpm --filter=@dewee/web build", next].join("\n");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
  const version = "          VITE_APP_VERSION: ${{ needs.version.outputs.version }}";

  it("accepts a checked build that sets the version, with or without an explicit empty flag", () => {
    expect(testCatalogReleaseViolations(release(["        env:", version]))).toEqual([]);
    expect(testCatalogReleaseViolations(release(["        env:", version, `          ${TEST_CATALOG_FLAG}: ""`]))).toEqual([]);
  });

  it("fails when a release build sets the flag, by value, expression or shell", () => {
    for (const line of [
      `          ${TEST_CATALOG_FLAG}: "1"`,
      `          ${TEST_CATALOG_FLAG}: 1`,
      `          ${TEST_CATALOG_FLAG}: \${{ needs.version.outputs.channel == 'beta' && '1' || '' }}`,
      `          run: echo "${TEST_CATALOG_FLAG}=1" >> "$GITHUB_ENV"`,
    ]) {
      expect([line, testCatalogReleaseViolations(release(["        env:", version, line])).length]).toEqual([line, 1]);
    }
  });

  it("fails when a build has no version in its env block, or is not checked next", () => {
    expect(testCatalogReleaseViolations(release([]))).toHaveLength(1);
    expect(testCatalogReleaseViolations(release(["        env:", '          VITE_APP_VERSION: ""']))).toHaveLength(1);
    expect(testCatalogReleaseViolations(release(["        with:", version]))).toHaveLength(1);
    expect(
      testCatalogReleaseViolations(release(["        env:", version], "      - name: Upload\n        run: gh release upload")),
    ).toHaveLength(1);
    const tauri = [
      "jobs:",
      "  desktop:",
      "    steps:",
      "      - name: Installers",
      "        uses: tauri-apps/tauri-action@0000000 # v0",
    ].join("\n");
    expect(testCatalogReleaseViolations(tauri)).toHaveLength(2);
    expect(testCatalogReleaseViolations("jobs:\n  none:\n    steps:\n      - run: echo")).toEqual(["no frontend build step found"]);
  });
});
