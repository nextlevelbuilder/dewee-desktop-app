import { acceptCatalog, type CatalogAcceptance } from "@dewee/core";

/**
 * TEST CATALOG loader: TEST ONLY.
 *
 * Until the signed core catalog pin exists, the Gateway contract and the host surface runtime
 * build against a clearly marked test catalog, signed with a throwaway test key. It is
 * enabled only by the build-time flag `VITE_DEWEE_TEST_CATALOG=1` (proposal), and never in a
 * release build: every beta and stable build defines `VITE_APP_VERSION`, and any defined value,
 * even an empty one, turns it off. CI fails if a release build configuration sets the flag or
 * builds without a version (`apps/web/src/release-workflow.test.ts`), and fails any CI or
 * release build whose output contains the fixture (`.github/scripts/check-no-test-catalog.mjs`).
 *
 * The condition sits inline with the dynamic import, so a build without the flag folds it to
 * `null` and never emits the fixture. This is the only application module that imports it.
 * Nothing calls this loader yet: lane 3 renders nothing in this build.
 */
export const loadTestCatalog: (() => Promise<CatalogAcceptance>) | null =
  import.meta.env.VITE_DEWEE_TEST_CATALOG === "1" && import.meta.env.VITE_APP_VERSION === undefined
    ? async () => {
        const fixture = await import("@dewee/core/core-catalog-test");
        return acceptCatalog(fixture.TEST_CATALOG_ENVELOPE, { catalogKey: fixture.TEST_CATALOG_KEY, allowTestCatalog: true });
      }
    : null;
