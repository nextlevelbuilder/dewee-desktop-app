/**
 * Signed payloads for Dewee's core catalog, its denylist and published compositions
 * (lane-3 security controls, U2 and B6). The envelope, its encoding and the algorithm are
 * proposals; `contracts/core-catalog/README.md` is the contract, and the same folder holds the
 * shared signature test vectors.
 *
 * - Every signature carries a `purpose`. The purpose is part of the signed bytes (DSSE
 *   pre-authentication encoding with a purpose-derived payload type), so relabelling an
 *   envelope's purpose breaks its signature.
 * - A key is accepted only for its own purpose: catalog and denylist signatures verify only
 *   against the catalog key, and composition signatures only against a composition key.
 * - Every refusal fails closed with a typed denial and never throws.
 *
 * Verification uses the Web Crypto API (Ed25519), so it runs the same on web/PWA and in the
 * desktop WebViews. Engines without Ed25519 in Web Crypto refuse with `algorithm_unsupported`.
 */
import signingKeys from "../../../contracts/core-catalog/signing-keys.json";

export type SignaturePurpose = "catalog" | "composition" | "denylist";
export const SIGNATURE_PURPOSES: readonly SignaturePurpose[] = ["catalog", "composition", "denylist"];

/** The envelope format id (proposal). */
export const SIGNED_ENVELOPE_FORMAT = "dewee-signed/v1";
/** The only signature algorithm this build accepts (proposal). */
export const SIGNATURE_ALGORITHM = "Ed25519";

export interface SignedEnvelope {
  format: typeof SIGNED_ENVELOPE_FORMAT;
  purpose: SignaturePurpose;
  alg: typeof SIGNATURE_ALGORITHM;
  keyId: string;
  /** The signed bytes, base64url without padding. */
  payload: string;
  /** The 64-byte Ed25519 signature over the DSSE encoding of the payload, base64url without padding. */
  signature: string;
}

/** Which configured key a slot holds. `test` is the throwaway key of the test catalog fixture. */
export type KeySlotName = "staging" | "production" | "composition" | "test";
const KEY_SLOT_NAMES: readonly KeySlotName[] = ["staging", "production", "composition", "test"];

/** A pinned key names its algorithm, so a key is never used under another one. */
export type KeySlot =
  | { state: "pinned"; slot: KeySlotName; keyId: string; alg: typeof SIGNATURE_ALGORITHM; publicKey: string }
  | { state: "unpinned"; slot: KeySlotName }
  | { state: "invalid"; slot: KeySlotName };

/** The keys a verification may use: the catalog key, and a composition key when one is known. */
export interface TrustAnchors {
  catalog: KeySlot;
  composition?: KeySlot;
}

export type SignatureDenialCode =
  | "envelope_malformed"
  | "purpose_missing"
  | "purpose_mismatch"
  | "algorithm_unsupported"
  | "crypto_unavailable"
  | "key_unpinned"
  | "key_invalid"
  | "key_unknown"
  | "signature_invalid";

export interface SignatureDenial {
  code: SignatureDenialCode;
  /** The key slot involved, for `key_unpinned`, `key_invalid` and `key_unknown`. */
  slot?: KeySlotName;
}

export type VerifyResult =
  | {
      ok: true;
      /** The verified payload bytes. */
      payload: Uint8Array<ArrayBuffer>;
      /** `sha256:<hex>` of the payload bytes: the digest a pin names. */
      digest: string;
    }
  | { ok: false; denial: SignatureDenial };

const KEY_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64URL = /^[A-Za-z0-9_-]*$/;
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
/** A catalog is a few kilobytes; anything far larger is refused before decoding. */
const MAX_PAYLOAD_CHARS = 1 << 20;

/** Decodes unpadded base64url, refusing any other alphabet, padding or non-canonical tail bits. */
export function decodeBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  let binary: string;
  try {
    binary = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4));
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return encodeBase64url(bytes) === text ? bytes : null;
}

export function encodeBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** The DSSE payload type that binds a purpose into the signed bytes (proposal). */
export function payloadTypeFor(purpose: SignaturePurpose): string {
  return `application/vnd.dewee.${purpose}+json`;
}

/**
 * The bytes a signature covers: DSSE v1 pre-authentication encoding,
 * `"DSSEv1" SP len(type) SP type SP len(body) SP body`, lengths in ASCII decimal bytes.
 */
export function signedBytes(purpose: SignaturePurpose, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const type = encoder.encode(payloadTypeFor(purpose));
  const head = encoder.encode(`DSSEv1 ${type.length} ${payloadTypeFor(purpose)} ${payload.length} `);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

/**
 * Reads one configured key: `null` is unpinned; exactly `{keyId, alg: "Ed25519", publicKey}`
 * with a 32-byte public key is pinned; anything else is invalid.
 */
export function parseKeySlot(slot: KeySlotName, raw: unknown): KeySlot {
  if (raw === null || raw === undefined) return { state: "unpinned", slot };
  if (!isRecord(raw)) return { state: "invalid", slot };
  const { keyId, alg, publicKey } = raw;
  if (Object.keys(raw).length !== 3 || typeof keyId !== "string" || !KEY_ID.test(keyId) || alg !== SIGNATURE_ALGORITHM) {
    return { state: "invalid", slot };
  }
  if (typeof publicKey !== "string" || decodeBase64url(publicKey)?.length !== ED25519_PUBLIC_KEY_BYTES) return { state: "invalid", slot };
  return { state: "pinned", slot, keyId, alg, publicKey };
}

/** Re-reads a slot handed in at runtime, so a missing or malformed slot fails closed instead of throwing. */
function slotFrom(raw: unknown, fallback: KeySlotName): KeySlot {
  if (!isRecord(raw)) return { state: "unpinned", slot: fallback };
  const slot = KEY_SLOT_NAMES.find((name) => name === raw.slot) ?? fallback;
  if (raw.state === "pinned") {
    const parsed = parseKeySlot(slot, { keyId: raw.keyId, alg: raw.alg, publicKey: raw.publicKey });
    return parsed.state === "pinned" ? parsed : { state: "invalid", slot };
  }
  return raw.state === "unpinned" ? { state: "unpinned", slot } : { state: "invalid", slot };
}

/**
 * The catalog keys pinned in this build (`contracts/core-catalog/signing-keys.json`). Neither
 * is pinned yet: the staging key is configuration still to be supplied, and the production
 * key is a pre-stable blocker that needs the owner's approval and custody decision.
 */
export const CATALOG_SIGNING_KEYS: Readonly<Record<"staging" | "production", KeySlot>> = Object.freeze({
  staging: parseKeySlot("staging", signingKeys.staging),
  production: parseKeySlot("production", signingKeys.production),
});

/**
 * The catalog key a release channel trusts: a beta build uses the staging key; every other
 * channel, including an unknown one, uses the production key, which fails closed until it is pinned.
 */
export function catalogKeyForChannel(channel: string | undefined, keys = CATALOG_SIGNING_KEYS): KeySlot {
  return channel === "beta" ? keys.staging : keys.production;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deny(code: SignatureDenialCode, slot?: KeySlotName): VerifyResult {
  return { ok: false, denial: slot ? { code, slot } : { code } };
}

function isPurpose(value: unknown): value is SignaturePurpose {
  return SIGNATURE_PURPOSES.some((purpose) => purpose === value);
}

/**
 * The key a purpose may verify against: catalog and denylist use the catalog key, compositions
 * a composition key. A composition key equal to the catalog key is refused, so the catalog
 * key never verifies a composition, whatever the configuration.
 */
function keyForPurpose(purpose: SignaturePurpose, anchors: unknown): KeySlot {
  const given = isRecord(anchors) ? anchors : {};
  const catalog = slotFrom(given.catalog, "production");
  switch (purpose) {
    case "catalog":
    case "denylist":
      return catalog;
    case "composition": {
      const composition = slotFrom(given.composition, "composition");
      if (composition.state === "pinned" && catalog.state === "pinned" && composition.publicKey === catalog.publicKey) {
        return { state: "invalid", slot: composition.slot };
      }
      return composition;
    }
  }
}

/**
 * Verifies a signed envelope for the purpose the caller expects. The expected purpose, not
 * the envelope's label, selects the key and builds the signed bytes. Never throws.
 */
export async function verifySignedEnvelope(envelope: unknown, expected: SignaturePurpose, anchors: TrustAnchors): Promise<VerifyResult> {
  if (!isPurpose(expected)) return deny("purpose_mismatch");
  if (!isRecord(envelope)) return deny("envelope_malformed");
  const known = new Set(["format", "purpose", "alg", "keyId", "payload", "signature"]);
  if (Object.keys(envelope).some((key) => !known.has(key)) || envelope.format !== SIGNED_ENVELOPE_FORMAT) {
    return deny("envelope_malformed");
  }
  if (envelope.purpose === undefined || envelope.purpose === null || envelope.purpose === "") return deny("purpose_missing");
  if (envelope.purpose !== expected) return deny("purpose_mismatch");
  if (envelope.alg !== SIGNATURE_ALGORITHM) return deny("algorithm_unsupported");
  const { keyId, payload, signature } = envelope;
  if (typeof keyId !== "string" || typeof payload !== "string" || typeof signature !== "string" || payload.length > MAX_PAYLOAD_CHARS) {
    return deny("envelope_malformed");
  }
  const payloadBytes = decodeBase64url(payload);
  const signatureBytes = decodeBase64url(signature);
  if (!payloadBytes || signatureBytes?.length !== ED25519_SIGNATURE_BYTES) return deny("envelope_malformed");

  const key = keyForPurpose(expected, anchors);
  if (key.state === "unpinned") return deny("key_unpinned", key.slot);
  if (key.state === "invalid") return deny("key_invalid", key.slot);
  if (keyId !== key.keyId) return deny("key_unknown", key.slot);
  if (envelope.alg !== key.alg) return deny("algorithm_unsupported");
  const rawKey = decodeBase64url(key.publicKey);
  if (rawKey?.length !== ED25519_PUBLIC_KEY_BYTES) return deny("key_invalid", key.slot);

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return deny("crypto_unavailable");
  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await subtle.importKey("raw", rawKey, { name: SIGNATURE_ALGORITHM }, false, ["verify"]);
  } catch {
    return deny("algorithm_unsupported");
  }
  try {
    const valid = await subtle.verify({ name: SIGNATURE_ALGORITHM }, cryptoKey, signatureBytes, signedBytes(expected, payloadBytes));
    if (!valid) return deny("signature_invalid");
  } catch {
    return deny("signature_invalid");
  }
  try {
    return { ok: true, payload: payloadBytes, digest: await sha256Digest(payloadBytes, subtle) };
  } catch {
    return deny("crypto_unavailable");
  }
}

/** `sha256:<lowercase hex>` of the bytes. */
export async function sha256Digest(bytes: Uint8Array<ArrayBuffer>, subtle: SubtleCrypto = crypto.subtle): Promise<string> {
  const hash = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
