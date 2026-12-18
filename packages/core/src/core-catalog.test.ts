import { describe, expect, it } from "vitest";
import manifestSchema from "../../../contracts/core-catalog/manifest.schema.json";
import signatureVectors from "../../../contracts/core-catalog/signature-vectors.json";
import testCatalogManifest from "../../../contracts/core-catalog/test-catalog.manifest.json";
import testCatalogSigned from "../../../contracts/core-catalog/test-catalog.signed.json";
import vectors from "../../../contracts/core-catalog/vectors.json";
import * as core from ".";
import {
  ARGUMENT_TYPES,
  acceptCatalog,
  type CatalogAcceptance,
  type CompileResult,
  type CoreCatalog,
  compileComposition,
  EFFECT_FUNCTION_RULES,
  FUNCTION_RETURN_TYPES,
  type ManifestResult,
  PROPERTY_TYPES,
  validateCatalogManifest,
} from "./core-catalog";
import {
  CATALOG_SIGNING_KEYS,
  catalogKeyForChannel,
  decodeBase64url,
  encodeBase64url,
  parseKeySlot,
  signedBytes,
} from "./core-catalog-signature";
import { TEST_CATALOG_ENVELOPE, TEST_CATALOG_KEY } from "./core-catalog-test-fixture";

type PatchOp = { op: "add" | "replace" | "remove"; path: string; value?: unknown };

/** Applies an RFC 6902 patch (add, replace and remove on object members) to a copy of the document. */
function applyPatch(document: unknown, ops: readonly PatchOp[]): unknown {
  const copy = structuredClone(document);
  for (const { op, path, value } of ops) {
    const tokens = path
      .split("/")
      .slice(1)
      .map((t) => t.replaceAll("~1", "/").replaceAll("~0", "~"));
    const last = tokens.pop()!;
    let target = copy as Record<string, unknown>;
    for (const t of tokens) target = target[t] as Record<string, unknown>;
    if (op === "remove") delete target[last];
    else target[last] = structuredClone(value);
  }
  return copy;
}

function catalogFrom(patch: readonly PatchOp[] = []): CoreCatalog {
  const result = validateCatalogManifest(applyPatch(testCatalogManifest, patch));
  if (!result.ok) throw new Error(`test catalog refused: ${JSON.stringify(result.denial)}`);
  return result.catalog;
}

interface ManifestVector {
  name: string;
  patch: PatchOp[];
  result: { ok: true } | { ok: false; denial: { code: string; path: string } };
}
interface CompositionVector {
  name: string;
  catalogPatch?: PatchOp[];
  message: unknown;
  result: CompileResult;
}
interface CatalogVector {
  name: string;
  allowTestCatalog: boolean;
  envelope: unknown;
  result: { ok: true; catalogId: string; digest: string } | { ok: false; denial: Record<string, string> };
}

/** The JSON imports widen literals, so the vectors are read through their documented shape. */
const manifestVectors = vectors.manifests as unknown as ManifestVector[];
const compositionVectors = vectors.compositions as unknown as CompositionVector[];
const catalogVectors = signatureVectors.catalogs as unknown as CatalogVector[];

function summary(result: ManifestResult) {
  return result.ok ? { ok: true } : { ok: false, denial: result.denial };
}

function acceptanceSummary(result: CatalogAcceptance) {
  return result.ok ? { ok: true, catalogId: result.pin.catalogId, digest: result.pin.digest } : { ok: false, denial: result.denial };
}

describe("core catalog manifest, by the shared vectors", () => {
  for (const vector of manifestVectors) {
    it(vector.name, () => {
      expect(summary(validateCatalogManifest(applyPatch(testCatalogManifest, vector.patch)))).toEqual(vector.result);
    });
  }

  it("refuses a definition flipping requiresUserActivation on each effect function", () => {
    for (const name of Object.keys(EFFECT_FUNCTION_RULES)) {
      const path = `/functions/${name}/requiresUserActivation`;
      expect(summary(validateCatalogManifest(applyPatch(testCatalogManifest, [{ op: "replace", path, value: false }])))).toEqual({
        ok: false,
        denial: { code: "rule_mismatch", path },
      });
    }
  });

  it("refuses non-object manifests and names that could reach a prototype", () => {
    for (const raw of [null, [], "catalog", 1])
      expect(summary(validateCatalogManifest(raw))).toEqual({ ok: false, denial: { code: "manifest_malformed", path: "" } });
    const proto = JSON.parse('{"__proto__":{"actionable":false,"properties":{}}}');
    expect(summary(validateCatalogManifest({ ...testCatalogManifest, components: proto }))).toEqual({
      ok: false,
      denial: { code: "manifest_malformed", path: "/components/__proto__" },
    });
  });

  it("loads the test catalog with the four effect functions under the compiled rules", () => {
    const catalog = catalogFrom();
    expect(catalog.test).toBe(true);
    for (const name of ["toolCall", "dataSet", "navOpen", "mediaPlay"]) {
      expect(catalog.functions.get(name)).toMatchObject({ kind: "effect", allowedCallers: "rendererOnly", requiresUserActivation: true });
    }
    expect([...catalog.components.keys()].sort()).toEqual([
      "Button",
      "Chart",
      "ChoicePicker",
      "Column",
      "Form",
      "List",
      "Media",
      "Table",
      "Text",
      "TextField",
    ]);
    expect([...catalog.components].filter(([, c]) => c.actionable).map(([name]) => name)).toEqual(["Button"]);
  });

  it("keeps the JSON Schema in step with the validator's vocabularies", () => {
    expect(manifestSchema.$defs.Property.properties.type.enum).toEqual([...PROPERTY_TYPES]);
    expect(manifestSchema.$defs.Argument.properties.type.enum).toEqual([...ARGUMENT_TYPES]);
    expect(manifestSchema.$defs.Function.properties.returnType.enum).toEqual([...FUNCTION_RETURN_TYPES]);
    expect(manifestSchema.$defs.Function.properties.allowedCallers.const).toBe("rendererOnly");
    expect(manifestSchema.properties.manifestVersion.const).toBe(1);
    expect(manifestSchema.properties.protocolVersion.const).toBe("1.0");
  });
});

describe("composition refusals, by the shared vectors", () => {
  for (const vector of compositionVectors) {
    it(vector.name, () => {
      expect(compileComposition(vector.message, catalogFrom(vector.catalogPatch))).toEqual(vector.result);
    });
  }

  it("covers every refusal this slice compiles", () => {
    const reasons = new Set(compositionVectors.flatMap((v) => (v.result.ok ? [] : [v.result.error.reason])));
    for (const reason of [
      "send_data_model",
      "unknown_component",
      "unknown_function",
      "function_not_implemented",
      "options_not_literal",
      "media_unavailable",
      "effect_outside_action",
      "expression_in_effect_argument",
      "literal_required",
      "user_message",
      "catalog_mismatch",
      "function_call_message",
    ]) {
      expect(reasons).toContain(reason);
    }
  });

  it("refuses callAgentFunction from a client like a renderer function call", () => {
    expect(compileComposition({ version: "1.0", callAgentFunction: {} }, catalogFrom())).toEqual({
      ok: false,
      error: { code: "VALIDATION_FAILED", reason: "function_call_message", path: "/callAgentFunction" },
    });
  });

  it("carries no free text in a refusal", () => {
    const result = compileComposition({ version: "1.0", createSurface: { surfaceId: "s", sendDataModel: true } }, catalogFrom());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(Object.keys(result.error).sort()).toEqual(["code", "path", "reason"]);
  });

  it("refuses a picker option list built from a tool result, however it is bound", () => {
    const picker = (options: unknown) => ({
      version: "1.0",
      updateComponents: {
        surfaceId: "s",
        components: [{ id: "p", component: "ChoicePicker", label: "Pick", options, value: { "@path": "/v" } }],
      },
    });
    for (const options of [
      { "@path": "/toolResult" },
      { "@call": "formatString", args: { value: "x" } },
      "a,b",
      [{ label: "A", value: { "@path": "/x" } }],
    ]) {
      const result = compileComposition(picker(options), catalogFrom());
      expect(result.ok ? null : result.error.reason).toBe("options_not_literal");
    }
  });
});

describe("catalog acceptance", () => {
  for (const vector of catalogVectors) {
    it(vector.name, async () => {
      const catalogKey = parseKeySlot("staging", signatureVectors.keys.catalog);
      expect(acceptanceSummary(await acceptCatalog(vector.envelope, { catalogKey, allowTestCatalog: vector.allowTestCatalog }))).toEqual(
        vector.result,
      );
    });
  }

  it("refuses a validly signed payload that is not a manifest", async () => {
    const catalogKey = parseKeySlot("staging", signatureVectors.keys.catalog);
    // The first signature vector signs `{"vector":"TEST ONLY"}` with the catalog key, purpose catalog.
    const notManifest = signatureVectors.signatures[0]!.envelope;
    expect(acceptanceSummary(await acceptCatalog(notManifest, { catalogKey, allowTestCatalog: true }))).toEqual({
      ok: false,
      denial: { code: "manifest_malformed", path: "/vector" },
    });
  });

  it("refuses a validly signed payload that is not UTF-8 JSON", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const publicKey = encodeBase64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const catalogKey = parseKeySlot("test", { keyId: "ephemeral-TEST-ONLY", alg: "Ed25519", publicKey });
    for (const [bytes, reason] of [
      [new Uint8Array([0xff, 0xfe, 0x7b]), "invalid_utf8"],
      [new TextEncoder().encode("{not json"), "invalid_json"],
    ] as const) {
      const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, signedBytes("catalog", bytes)));
      const envelope = {
        format: "dewee-signed/v1",
        purpose: "catalog",
        alg: "Ed25519",
        keyId: "ephemeral-TEST-ONLY",
        payload: encodeBase64url(bytes),
        signature: encodeBase64url(signature),
      };
      expect(acceptanceSummary(await acceptCatalog(envelope, { catalogKey, allowTestCatalog: true }))).toEqual({
        ok: false,
        denial: { code: "payload_malformed", reason },
      });
    }
  });

  it("never throws on missing options: no key reads as unpinned, and the test catalog stays off", async () => {
    const catalogKey = parseKeySlot("staging", signatureVectors.keys.catalog);
    for (const options of [undefined, null, {}, { catalogKey: undefined, allowTestCatalog: true }]) {
      const result = await acceptCatalog(TEST_CATALOG_ENVELOPE, options as never);
      expect(acceptanceSummary(result)).toEqual({ ok: false, denial: { code: "key_unpinned", slot: "production" } });
    }
    const testSigned = catalogVectors.find((v) => v.name === "a validly signed test catalog where the test catalog is enabled")!.envelope;
    for (const allowTestCatalog of [undefined, "true", 1]) {
      const result = await acceptCatalog(testSigned, { catalogKey, allowTestCatalog } as never);
      expect(acceptanceSummary(result)).toEqual({ ok: false, denial: { code: "test_catalog_refused" } });
    }
  });

  it("refuses every catalog while the build's key is not pinned", async () => {
    for (const channel of ["beta", "stable"]) {
      const result = await acceptCatalog(TEST_CATALOG_ENVELOPE, { catalogKey: catalogKeyForChannel(channel), allowTestCatalog: true });
      expect(acceptanceSummary(result)).toEqual({
        ok: false,
        denial: { code: "key_unpinned", slot: channel === "beta" ? "staging" : "production" },
      });
    }
  });
});

describe("test catalog fixture (TEST ONLY)", () => {
  it("is marked as a test catalog in its id, title and test flag", () => {
    expect(testCatalogManifest.test).toBe(true);
    expect(testCatalogManifest.catalogId).toContain("TEST-ONLY");
    expect(testCatalogManifest.title).toMatch(/^TEST ONLY/);
    expect(TEST_CATALOG_KEY).toMatchObject({ state: "pinned", slot: "test" });
    if (TEST_CATALOG_KEY.state === "pinned") expect(TEST_CATALOG_KEY.keyId).toContain("TEST-ONLY");
  });

  it("signs exactly the readable manifest", () => {
    const payload = decodeBase64url(testCatalogSigned.envelope.payload);
    expect(payload).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(payload!))).toEqual(testCatalogManifest);
  });

  it("verifies with its test key only where the test catalog is enabled", async () => {
    const enabled = await acceptCatalog(TEST_CATALOG_ENVELOPE, { catalogKey: TEST_CATALOG_KEY, allowTestCatalog: true });
    expect(enabled.ok).toBe(true);
    if (enabled.ok) expect(enabled.pin.catalogId).toBe(testCatalogManifest.catalogId);
    const disabled = await acceptCatalog(TEST_CATALOG_ENVELOPE, { catalogKey: TEST_CATALOG_KEY, allowTestCatalog: false });
    expect(acceptanceSummary(disabled)).toEqual({ ok: false, denial: { code: "test_catalog_refused" } });
  });

  it("never verifies against the keys a release build pins", async () => {
    for (const catalogKey of Object.values(CATALOG_SIGNING_KEYS)) {
      expect((await acceptCatalog(TEST_CATALOG_ENVELOPE, { catalogKey, allowTestCatalog: true })).ok).toBe(false);
    }
  });

  it("is not reachable through the package index", () => {
    expect(Object.keys(core)).not.toContain("TEST_CATALOG_ENVELOPE");
    expect(Object.keys(core)).not.toContain("TEST_CATALOG_KEY");
    expect(Object.keys(core)).toContain("acceptCatalog");
  });
});
