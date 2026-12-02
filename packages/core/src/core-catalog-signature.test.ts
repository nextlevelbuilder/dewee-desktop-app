import { afterEach, describe, expect, it, vi } from "vitest";
import vectors from "../../../contracts/core-catalog/signature-vectors.json";
import envelopeSchema from "../../../contracts/core-catalog/signed-envelope.schema.json";
import signingKeys from "../../../contracts/core-catalog/signing-keys.json";
import {
  CATALOG_SIGNING_KEYS,
  catalogKeyForChannel,
  decodeBase64url,
  encodeBase64url,
  type KeySlot,
  parseKeySlot,
  SIGNATURE_PURPOSES,
  type SignaturePurpose,
  signedBytes,
  type TrustAnchors,
  verifySignedEnvelope,
} from "./core-catalog-signature";

const anchors: TrustAnchors = {
  catalog: parseKeySlot("staging", vectors.keys.catalog),
  composition: parseKeySlot("composition", vectors.keys.composition),
};
interface SignatureVector {
  name: string;
  expect: SignaturePurpose;
  envelope: Record<string, unknown>;
  result: { ok: true; digest: string } | { ok: false; denial: string };
}
/** The JSON import widens literals, so the vectors are read through their documented shape. */
const signatureVectors = vectors.signatures as unknown as SignatureVector[];
const vector = (name: string) => signatureVectors.find((v) => v.name === name)!.envelope;
const catalogSigned = vector("catalog signature by the catalog key");

/** A throwaway Ed25519 pair made in memory for one test; the private half never leaves the test. */
async function ephemeralKey(keyId: string) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = encodeBase64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const sign = async (purpose: SignaturePurpose, payload: Uint8Array<ArrayBuffer>) => ({
    format: "dewee-signed/v1",
    purpose,
    alg: "Ed25519",
    keyId,
    payload: encodeBase64url(payload),
    signature: encodeBase64url(
      new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, signedBytes(purpose, payload))),
    ),
  });
  return { slot: parseKeySlot("test", { keyId, alg: "Ed25519", publicKey }), sign };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("signed envelope verification, by the shared vectors", () => {
  it("anchors the vector keys as pinned", () => {
    expect(anchors.catalog.state).toBe("pinned");
    expect(anchors.composition?.state).toBe("pinned");
  });

  for (const { name, expect: purpose, envelope, result: expected } of signatureVectors) {
    it(name, async () => {
      const result = await verifySignedEnvelope(envelope, purpose, anchors);
      if (expected.ok) {
        expect(result).toMatchObject({ ok: true, digest: expected.digest });
      } else {
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.denial.code).toBe(expected.denial);
      }
    });
  }

  it("covers a wrong key, a wrong purpose and a changed byte for every purpose class", () => {
    const denials = new Set(signatureVectors.flatMap((v) => (v.result.ok ? [] : [v.result.denial])));
    for (const code of [
      "purpose_mismatch",
      "purpose_missing",
      "signature_invalid",
      "key_unknown",
      "algorithm_unsupported",
      "envelope_malformed",
    ]) {
      expect(denials).toContain(code);
    }
  });

  it("never verifies a catalog with the composition key, even when the composition key is the only one pinned", async () => {
    const onlyComposition: TrustAnchors = { catalog: { state: "unpinned", slot: "production" }, composition: anchors.composition };
    const relabelled = vector("composition signature relabelled as a catalog");
    expect(await verifySignedEnvelope(relabelled, "catalog", onlyComposition)).toEqual({
      ok: false,
      denial: { code: "key_unpinned", slot: "production" },
    });
  });

  it("returns the verified payload bytes and their digest", async () => {
    const result = await verifySignedEnvelope(catalogSigned, "catalog", anchors);
    expect(result.ok).toBe(true);
    if (result.ok) expect(new TextDecoder().decode(result.payload)).toBe('{"vector":"TEST ONLY"}');
  });

  it("recovers after a refusal: verification keeps no state, so the untouched envelope still verifies", async () => {
    const tampered = vector("one payload byte changed");
    expect((await verifySignedEnvelope(tampered, "catalog", anchors)).ok).toBe(false);
    expect((await verifySignedEnvelope(catalogSigned, "catalog", anchors)).ok).toBe(true);
  });

  it("refuses non-objects and wrong formats as malformed", async () => {
    for (const envelope of [null, "x", [], 1, { ...catalogSigned, format: "dsse" }]) {
      expect(await verifySignedEnvelope(envelope, "catalog", anchors)).toEqual({ ok: false, denial: { code: "envelope_malformed" } });
    }
  });
});

describe("signing a fresh test-only key end to end", () => {
  it("verifies its own signature and refuses it under another purpose", async () => {
    const key = await ephemeralKey("ephemeral-TEST-ONLY");
    const payload = new TextEncoder().encode('{"catalogId":"x"}');
    // One key stands in for each anchor in turn; a composition anchor never shares the catalog key.
    const trustFor = (purpose: SignaturePurpose): TrustAnchors =>
      purpose === "composition" ? { catalog: CATALOG_SIGNING_KEYS.production, composition: key.slot } : { catalog: key.slot };
    for (const purpose of SIGNATURE_PURPOSES) {
      const envelope = await key.sign(purpose, payload);
      expect((await verifySignedEnvelope(envelope, purpose, trustFor(purpose))).ok).toBe(true);
      for (const other of SIGNATURE_PURPOSES.filter((p) => p !== purpose)) {
        const result = await verifySignedEnvelope({ ...envelope, purpose: other }, other, trustFor(other));
        expect(result).toEqual({ ok: false, denial: { code: "signature_invalid" } });
      }
    }
  });
});

describe("fail-closed environments", () => {
  it("refuses with crypto_unavailable when Web Crypto is missing", async () => {
    vi.stubGlobal("crypto", undefined);
    expect(await verifySignedEnvelope(catalogSigned, "catalog", anchors)).toEqual({ ok: false, denial: { code: "crypto_unavailable" } });
  });

  it("refuses with algorithm_unsupported when the engine has no Ed25519", async () => {
    vi.spyOn(crypto.subtle, "importKey").mockRejectedValue(new DOMException("Unrecognized name", "NotSupportedError"));
    expect(await verifySignedEnvelope(catalogSigned, "catalog", anchors)).toEqual({ ok: false, denial: { code: "algorithm_unsupported" } });
  });

  it("refuses with signature_invalid when verification itself throws", async () => {
    vi.spyOn(crypto.subtle, "verify").mockRejectedValue(new Error("engine failure"));
    expect(await verifySignedEnvelope(catalogSigned, "catalog", anchors)).toEqual({ ok: false, denial: { code: "signature_invalid" } });
  });
});

describe("pinned catalog keys", () => {
  it("pins no staging or production key yet, and never a private key", () => {
    expect(signingKeys.staging).toBeNull();
    expect(signingKeys.production).toBeNull();
    expect(Object.keys(signingKeys).sort()).toEqual(["$comment", "production", "staging"]);
    expect(CATALOG_SIGNING_KEYS.staging).toEqual({ state: "unpinned", slot: "staging" });
    expect(CATALOG_SIGNING_KEYS.production).toEqual({ state: "unpinned", slot: "production" });
  });

  it("uses the staging key for beta and the production key for everything else", () => {
    expect(catalogKeyForChannel("beta").slot).toBe("staging");
    for (const channel of ["stable", "dev", "", "BETA", undefined]) expect(catalogKeyForChannel(channel).slot).toBe("production");
  });

  it("fails closed with a typed state while the production key is not pinned (pre-stable blocker)", async () => {
    const result = await verifySignedEnvelope(catalogSigned, "catalog", { catalog: catalogKeyForChannel("stable") });
    expect(result).toEqual({ ok: false, denial: { code: "key_unpinned", slot: "production" } });
  });

  it("fails closed while the staging key is not pinned, and verifies once a key is pinned in its slot", async () => {
    expect(await verifySignedEnvelope(catalogSigned, "catalog", { catalog: catalogKeyForChannel("beta") })).toEqual({
      ok: false,
      denial: { code: "key_unpinned", slot: "staging" },
    });
    const pinned = { staging: parseKeySlot("staging", vectors.keys.catalog), production: CATALOG_SIGNING_KEYS.production };
    expect((await verifySignedEnvelope(catalogSigned, "catalog", { catalog: catalogKeyForChannel("beta", pinned) })).ok).toBe(true);
  });

  it("treats a malformed key configuration as invalid, never as pinned", async () => {
    const good = vectors.keys.catalog;
    const invalid: unknown[] = [
      "key",
      [],
      { keyId: good.keyId },
      { keyId: good.keyId, publicKey: good.publicKey },
      { ...good, alg: "ES256" },
      { ...good, extra: 1 },
      { keyId: "bad id", publicKey: good.publicKey },
      { keyId: good.keyId, publicKey: good.publicKey.slice(0, 40) },
      { keyId: good.keyId, publicKey: `${good.publicKey}=` },
    ];
    for (const raw of invalid) expect(parseKeySlot("staging", raw)).toEqual({ state: "invalid", slot: "staging" });
    const slot: KeySlot = { state: "invalid", slot: "staging" };
    expect(await verifySignedEnvelope(catalogSigned, "catalog", { catalog: slot })).toEqual({
      ok: false,
      denial: { code: "key_invalid", slot: "staging" },
    });
  });
});

describe("fail-closed inputs", () => {
  it("never throws on missing or malformed anchors and slots: they read as unpinned or invalid", async () => {
    const cases: [unknown, { code: string; slot?: string }][] = [
      [undefined, { code: "key_unpinned", slot: "production" }],
      [null, { code: "key_unpinned", slot: "production" }],
      [{}, { code: "key_unpinned", slot: "production" }],
      [{ catalog: undefined }, { code: "key_unpinned", slot: "production" }],
      [{ catalog: "key" }, { code: "key_unpinned", slot: "production" }],
      [{ catalog: { state: "pinned", slot: "staging" } }, { code: "key_invalid", slot: "staging" }],
      [{ catalog: { state: "pinned", slot: "staging", ...vectors.keys.catalog, alg: "ES256" } }, { code: "key_invalid", slot: "staging" }],
      [{ catalog: { state: "other", slot: "nowhere" } }, { code: "key_invalid", slot: "production" }],
    ];
    for (const [given, denial] of cases) {
      expect(await verifySignedEnvelope(catalogSigned, "catalog", given as TrustAnchors)).toEqual({ ok: false, denial });
    }
  });

  it("refuses an expected purpose outside the known set, even for a signature over that payload type", async () => {
    const key = await ephemeralKey("ephemeral-TEST-ONLY");
    const payload = new TextEncoder().encode("{}");
    const envelope = { ...(await key.sign("catalog", payload)), purpose: "deployment" };
    for (const expected of ["deployment", "bogus", "", undefined]) {
      const result = await verifySignedEnvelope(envelope, expected as SignaturePurpose, { catalog: key.slot });
      expect(result).toEqual({ ok: false, denial: { code: "purpose_mismatch" } });
    }
  });

  it("refuses a composition anchor that holds the catalog key", async () => {
    const key = await ephemeralKey("ephemeral-TEST-ONLY");
    const envelope = await key.sign("composition", new TextEncoder().encode("{}"));
    const shared = parseKeySlot("composition", {
      keyId: "ephemeral-TEST-ONLY",
      alg: "Ed25519",
      publicKey: key.slot.state === "pinned" ? key.slot.publicKey : "",
    });
    expect(await verifySignedEnvelope(envelope, "composition", { catalog: key.slot, composition: shared })).toEqual({
      ok: false,
      denial: { code: "key_invalid", slot: "composition" },
    });
    // With the catalog anchor unpinned, the same composition key verifies.
    expect(
      (await verifySignedEnvelope(envelope, "composition", { catalog: CATALOG_SIGNING_KEYS.production, composition: shared })).ok,
    ).toBe(true);
  });
});

describe("base64url", () => {
  it("round-trips bytes and refuses padding, other alphabets and non-canonical tails", () => {
    const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
    expect(decodeBase64url(encodeBase64url(bytes))).toEqual(bytes);
    for (const text of ["AA==", "A+8", "A/8", "A", "AB", "AAB", "a b"]) expect([text, decodeBase64url(text)]).toEqual([text, null]);
    expect(decodeBase64url("")).toEqual(new Uint8Array());
  });
});

describe("signed envelope schema", () => {
  it("names the same purposes, algorithm and format as the verifier", () => {
    expect(envelopeSchema.properties.purpose.enum).toEqual([...SIGNATURE_PURPOSES]);
    expect(envelopeSchema.properties.alg.const).toBe("Ed25519");
    expect(envelopeSchema.properties.format.const).toBe("dewee-signed/v1");
  });
});
