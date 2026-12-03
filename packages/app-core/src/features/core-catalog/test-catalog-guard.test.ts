import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The test-catalog guard. CI runs this file on every PR, whatever the affected selection.
 * The release workflow half lives in `apps/web/src/release-workflow.test.ts`; the backstop
 * for any import this scan cannot see (a computed specifier, say) is the build-output check,
 * `.github/scripts/check-no-test-catalog.mjs`, after every CI and release build.
 */

const FLAG = "VITE_DEWEE_TEST_CATALOG";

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

  it("is off in a beta or stable build even with the flag set, including an empty version", async () => {
    expect(await loader("1", "0.4.0-beta.3")).toBeNull();
    expect(await loader("1", "0.4.0")).toBeNull();
    expect(await loader("1", "")).toBeNull();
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

/** Specifiers that reach the fixture module, in any spelling: quotes or backticks, an extension or a query. */
const FIXTURE_MODULE = /core-catalog-test(?:-fixture)?(?![\w-])/;
/** The fixture data files, each of which holds a signed test catalog or test keys. */
const FIXTURE_DATA = /test-catalog\.(?:signed|manifest)\.json|signature-vectors\.json|core-catalog\/vectors\.json/;

const LOADER = "./test-catalog-loader.ts";
const FIXTURE = "../../../../core/src/core-catalog-test-fixture.ts";

/** Modules that name the fixture outside the one module allowed for each. */
function fixtureImportViolations(sources: Record<string, string>): string[] {
  return Object.entries(sources).flatMap(([path, text]) => [
    ...(FIXTURE_MODULE.test(text) && path !== LOADER ? [`${path} imports the test catalog fixture`] : []),
    ...(FIXTURE_DATA.test(text) && path !== FIXTURE ? [`${path} reads a test catalog fixture file`] : []),
  ]);
}

describe("test catalog reachability", () => {
  // Application sources and build configs; tests may import the fixture directly.
  const sources = import.meta.glob(
    [
      "../../../../../{apps,packages}/*/{src,dev}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
      "../../../../../{apps,packages}/*/*.{ts,js,mjs,cjs,mts,cts}",
      "!**/*.test.{ts,tsx}",
      "!**/node_modules/**",
    ],
    { query: "?raw", import: "default", eager: true },
  ) as Record<string, string>;

  it("is reached only through the gated loader, and the fixture files only through the fixture module", () => {
    // Keys are relative to this file; the scan covers every app and package, the core barrel included.
    const paths = Object.keys(sources);
    expect(paths).toContain("../../../../core/src/index.ts");
    expect(paths).toContain(FIXTURE);
    expect(paths.some((path) => path.startsWith("../../../../../apps/web/src/"))).toBe(true);
    expect(paths.some((path) => path.startsWith("../../../../../apps/desktop/src/"))).toBe(true);
    expect(paths).toContain("../../../../../apps/web/vite.config.ts");
    expect(fixtureImportViolations(sources)).toEqual([]);
  });

  it("catches every import spelling of the fixture", () => {
    const spellings = [
      'import { TEST_CATALOG_KEY } from "@dewee/core/core-catalog-test";',
      "void import(`@dewee/core/core-catalog-test`);",
      "const m = await import('@dewee/core/core-catalog-test');",
      'export { TEST_CATALOG_KEY } from "./core-catalog-test-fixture.js";',
      'import * as f from "./core-catalog-test-fixture";',
      'import raw from "../../contracts/core-catalog/test-catalog.signed.json?raw";',
      'import v from "../../contracts/core-catalog/signature-vectors.json";',
      'import m from "../../contracts/core-catalog/test-catalog.manifest.json";',
      'import v from "../../contracts/core-catalog/vectors.json";',
    ];
    for (const text of spellings)
      expect([text, fixtureImportViolations({ "../../../../../apps/web/src/main.tsx": text }).length]).toEqual([text, 1]);
    // The script that signs the fixtures and the shipped key config are not the fixture.
    expect(
      fixtureImportViolations({ "../../../../core/src/x.ts": 'import k from "../../../contracts/core-catalog/signing-keys.json";' }),
    ).toEqual([]);
    expect(fixtureImportViolations({ "../../../../core/src/x.ts": "// sign-core-catalog-test-vectors.ts" })).toEqual([]);
  });
});
