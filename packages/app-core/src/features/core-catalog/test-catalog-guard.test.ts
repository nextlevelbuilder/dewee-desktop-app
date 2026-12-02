import { afterEach, describe, expect, it, vi } from "vitest";
import releaseWorkflow from "../../../../../.github/workflows/release.yml?raw";

const FLAG = "VITE_DEWEE_TEST_CATALOG";

/** The steps of a workflow, each as its text from `- ` to the next step at the same indent. */
function steps(workflow: string): string[] {
  return workflow.split(/\r?\n(?= {6}- )/).slice(1);
}

/**
 * Where a release workflow could turn the test catalog on. The flag may appear only as an
 * explicit empty value; any other mention (a value, an expression, a shell export, a write to
 * `$GITHUB_ENV`) is reported. Every build step must also set `VITE_APP_VERSION`, which turns
 * the test catalog off in the build even if the flag reaches it some other way (an `.env` file).
 */
function testCatalogViolations(workflow: string): string[] {
  const violations: string[] = [];
  for (const line of workflow.split(/\r?\n/)) {
    if (line.includes(FLAG) && !new RegExp(`^\\s*${FLAG}:\\s*(""|'')\\s*(#.*)?$`).test(line))
      violations.push(`sets ${FLAG}: ${line.trim()}`);
  }
  const builds = steps(workflow).filter(
    (step) => step.includes("pnpm --filter @dewee/web build") || step.includes("tauri-apps/tauri-action"),
  );
  if (builds.length === 0) violations.push("no release build step found");
  for (const build of builds) {
    if (!/^\s+VITE_APP_VERSION: \$\{\{ needs\.version\.outputs\.version \}\}\s*$/m.test(build)) {
      violations.push(`build step without VITE_APP_VERSION: ${build.split(/\r?\n/)[0]?.trim()}`);
    }
  }
  return violations;
}

describe("test catalog release guard (CI)", () => {
  it("no beta or stable build configuration enables the test catalog", () => {
    expect(testCatalogViolations(releaseWorkflow)).toEqual([]);
  });

  it("fails when a release build sets the flag, by value, expression or shell", () => {
    const build = (env: string) =>
      [
        "jobs:",
        "  web:",
        "    steps:",
        "      - name: Build Dewee Chat web/PWA",
        "        env:",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
        "          VITE_APP_VERSION: ${{ needs.version.outputs.version }}",
        env,
        "        run: pnpm --filter @dewee/web build",
      ].join("\n");
    expect(testCatalogViolations(build('          VITE_DEWEE_DEMO: ""'))).toEqual([]);
    expect(testCatalogViolations(build('          VITE_DEWEE_TEST_CATALOG: ""'))).toEqual([]);
    for (const env of [
      '          VITE_DEWEE_TEST_CATALOG: "1"',
      "          VITE_DEWEE_TEST_CATALOG: 1",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
      "          VITE_DEWEE_TEST_CATALOG: ${{ needs.version.outputs.channel == 'beta' && '1' || '' }}",
      '          run: echo "VITE_DEWEE_TEST_CATALOG=1" >> "$GITHUB_ENV"',
    ]) {
      expect(testCatalogViolations(build(env))).toHaveLength(1);
    }
  });

  it("fails when a release build step does not mark itself as a release build", () => {
    const tauri = [
      "      - name: Build and upload installers",
      "        uses: tauri-apps/tauri-action@0000000 # v0",
      "        with:",
      "          projectPath: apps/desktop",
    ].join("\n");
    expect(testCatalogViolations(`jobs:\n  desktop:\n    steps:\n${tauri}`)).toHaveLength(1);
    expect(testCatalogViolations("jobs:\n  none:\n    steps:\n      - run: echo")).toEqual(["no release build step found"]);
  });
});

describe("test catalog loader", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function loader(flag: string | undefined, version: string | undefined) {
    vi.stubEnv(FLAG, flag);
    vi.stubEnv("VITE_APP_VERSION", version);
    vi.resetModules();
    return (await import("./test-catalog-loader")).loadTestCatalog;
  }

  it("is off by default", async () => {
    expect(await loader(undefined, undefined)).toBeNull();
    expect(await loader("", undefined)).toBeNull();
    expect(await loader("true", undefined)).toBeNull();
  });

  it("is off in a beta or stable build even with the flag set", async () => {
    expect(await loader("1", "0.4.0-beta.3")).toBeNull();
    expect(await loader("1", "0.4.0")).toBeNull();
  });

  it("loads and verifies the test catalog only with the flag set outside a release build", async () => {
    const load = await loader("1", undefined);
    expect(load).not.toBeNull();
    const result = await load!();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.catalog.test).toBe(true);
      expect(result.pin.catalogId).toContain("TEST-ONLY");
    }
  });
});

describe("test catalog reachability", () => {
  // Application sources only; tests may import the fixture directly.
  const sources = import.meta.glob(["../../../../../{apps,packages}/*/src/**/*.{ts,tsx}", "!**/*.test.{ts,tsx}"], {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  it("is imported by no application module except the gated loader", () => {
    // Keys are relative to this file; the scan covers every app and package, the core barrel included.
    const paths = Object.keys(sources);
    expect(paths).toContain("../../../../core/src/index.ts");
    expect(paths.some((path) => path.startsWith("../../../../../apps/web/src/"))).toBe(true);
    expect(paths.some((path) => path.startsWith("../../../../../apps/desktop/src/"))).toBe(true);
    const importers = (pattern: RegExp) =>
      Object.entries(sources)
        .filter(([, text]) => pattern.test(text))
        .map(([path]) => path);
    // The fixture module, through its package subpath or its file.
    expect(importers(/core-catalog-test(-fixture)?["']/)).toEqual(["./test-catalog-loader.ts"]);
    // The signed fixture itself, read directly.
    expect(importers(/test-catalog\.signed\.json["']/)).toEqual(["../../../../core/src/core-catalog-test-fixture.ts"]);
  });
});
