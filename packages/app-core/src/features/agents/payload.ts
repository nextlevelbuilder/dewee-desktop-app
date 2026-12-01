/**
 * Readers for RPC payloads whose shapes are not yet pinned by a published
 * contract. Entries inside a recognised payload are read tolerantly, but a
 * payload whose top level is not recognised throws `PayloadShapeError`, so a
 * wrong guess about the wire shape surfaces as an error instead of a false
 * "nothing here" state.
 */

export type Rec = Record<string, unknown>;

/** The server answered, but not in a shape this client understands. */
export class PayloadShapeError extends Error {
  constructor(method: string) {
    super(`Unrecognised ${method} response`);
    this.name = "PayloadShapeError";
  }
}

export function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(r: Rec, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

export function num(r: Rec, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

/** A list either as the payload itself or under one of the given keys; anything else is a shape error. */
export function requireList(method: string, raw: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (isRec(raw)) {
    for (const k of keys) {
      const v = raw[k];
      if (Array.isArray(v)) return v;
    }
  }
  throw new PayloadShapeError(method);
}

/** A record carrying at least one of the given keys; anything else is a shape error. */
export function requireRecord(method: string, raw: unknown, ...keys: string[]): Rec {
  if (isRec(raw) && keys.some((k) => raw[k] !== undefined)) return raw;
  throw new PayloadShapeError(method);
}

/** Optional list field: absent means "not reported"; present but not a list is a shape error. */
export function optionalList(method: string, r: Rec, ...keys: string[]): unknown[] | undefined {
  for (const k of keys) {
    const v = r[k];
    if (v === undefined) continue;
    if (Array.isArray(v)) return v;
    throw new PayloadShapeError(method);
  }
  return undefined;
}
