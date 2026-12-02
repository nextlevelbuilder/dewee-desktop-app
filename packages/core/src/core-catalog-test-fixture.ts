/**
 * TEST CATALOG FIXTURE: TEST ONLY.
 *
 * A core catalog v1 signed with a throwaway test key, for the Gateway contract and the host
 * surface runtime to build against until the signed catalog pin exists. The private half of
 * the test key was generated in memory and discarded (`scripts/sign-core-catalog-test-vectors.ts`);
 * it signs nothing else and is never a staging or production key. The manifest is marked
 * `test`, so `acceptCatalog` refuses it unless the caller enables the test catalog.
 *
 * This module is not exported from the package index. Application code reaches it only
 * through the test catalog loader in app-core, which a build includes only when
 * `VITE_DEWEE_TEST_CATALOG=1` and the build is not a release build. CI fails if a beta or
 * stable build configuration enables it.
 */
import fixture from "../../../contracts/core-catalog/test-catalog.signed.json";
import { type KeySlot, parseKeySlot } from "./core-catalog-signature";

/** The signed test catalog envelope (purpose `catalog`). */
export const TEST_CATALOG_ENVELOPE: unknown = fixture.envelope;

/** The throwaway public key that verifies the test catalog. Trusted only where the test catalog is enabled. */
export const TEST_CATALOG_KEY: KeySlot = parseKeySlot("test", fixture.testPublicKey);
