/**
 * A strict JSON reader for signed payloads, so one signed byte string can be read only one
 * way. The payload is RFC 7493 I-JSON in UTF-8 with:
 * - no byte order mark;
 * - no duplicate member names in any object;
 * - numbers written as plain integers only (no fraction, exponent or `-0`), within the safe range;
 * - no unpaired surrogate escapes;
 * - nesting at most 64 levels deep.
 *
 * `JSON.parse` keeps the last of two duplicate members and accepts `1.0e0`, while other
 * parsers keep the first or refuse; refusing both shapes keeps every verifier reading the same
 * value. Objects are built with own properties only, so a `__proto__` member never changes a
 * prototype. Never throws.
 */

export type StrictJsonError = "invalid_utf8" | "byte_order_mark" | "duplicate_member" | "number_not_integer" | "invalid_json" | "too_deep";

export type StrictJsonResult = { ok: true; value: unknown } | { ok: false; error: StrictJsonError };

const MAX_DEPTH = 64;
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const PLAIN_INTEGER = /^-?(?:0|[1-9][0-9]*)$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

class StrictJsonFailure extends Error {
  constructor(readonly reason: StrictJsonError) {
    super(reason);
  }
}

class Reader {
  private i = 0;
  constructor(private readonly text: string) {}

  document(): unknown {
    const value = this.value(0);
    this.space();
    if (this.i !== this.text.length) this.fail("invalid_json");
    return value;
  }

  private fail(reason: StrictJsonError): never {
    throw new StrictJsonFailure(reason);
  }

  private space(): void {
    while (this.i < this.text.length && " \t\n\r".includes(this.text[this.i]!)) this.i++;
  }

  private value(depth: number): unknown {
    if (depth > MAX_DEPTH) this.fail("too_deep");
    this.space();
    const c = this.text[this.i];
    if (c === "{") return this.object(depth);
    if (c === "[") return this.array(depth);
    if (c === '"') return this.string();
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) return this.number();
    for (const [word, literal] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (this.text.startsWith(word, this.i)) {
        this.i += word.length;
        return literal;
      }
    }
    return this.fail("invalid_json");
  }

  private object(depth: number): Record<string, unknown> {
    this.i++;
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.space();
    if (this.text[this.i] === "}") {
      this.i++;
      return out;
    }
    for (;;) {
      this.space();
      if (this.text[this.i] !== '"') this.fail("invalid_json");
      const key = this.string();
      if (seen.has(key)) this.fail("duplicate_member");
      seen.add(key);
      this.space();
      if (this.text[this.i] !== ":") this.fail("invalid_json");
      this.i++;
      Object.defineProperty(out, key, { value: this.value(depth + 1), enumerable: true, writable: true, configurable: true });
      this.space();
      const next = this.text[this.i++];
      if (next === "}") return out;
      if (next !== ",") this.fail("invalid_json");
    }
  }

  private array(depth: number): unknown[] {
    this.i++;
    const out: unknown[] = [];
    this.space();
    if (this.text[this.i] === "]") {
      this.i++;
      return out;
    }
    for (;;) {
      out.push(this.value(depth + 1));
      this.space();
      const next = this.text[this.i++];
      if (next === "]") return out;
      if (next !== ",") this.fail("invalid_json");
    }
  }

  private string(): string {
    const start = this.i;
    this.i++;
    for (;;) {
      const c = this.text[this.i];
      if (c === undefined || c < " ") this.fail("invalid_json");
      if (c === '"') break;
      if (c === "\\") {
        const e = this.text[this.i + 1];
        if (e === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(this.text.slice(this.i + 2, this.i + 6))) this.fail("invalid_json");
          this.i += 6;
        } else if (e !== undefined && '"\\/bfnrt'.includes(e)) {
          this.i += 2;
        } else {
          this.fail("invalid_json");
        }
        continue;
      }
      this.i++;
    }
    this.i++;
    const value = JSON.parse(this.text.slice(start, this.i)) as string;
    if (LONE_SURROGATE.test(value)) this.fail("invalid_json");
    return value;
  }

  private number(): number {
    NUMBER.lastIndex = this.i;
    const match = NUMBER.exec(this.text);
    if (!match) return this.fail("invalid_json");
    const literal = match[0];
    this.i += literal.length;
    if (!PLAIN_INTEGER.test(literal) || literal === "-0") this.fail("number_not_integer");
    const value = Number(literal);
    if (!Number.isSafeInteger(value)) this.fail("number_not_integer");
    return value;
  }
}

/** Reads signed payload bytes as strict I-JSON (see the module comment). */
export function parseStrictJson(bytes: Uint8Array): StrictJsonResult {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { ok: false, error: "byte_order_mark" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, error: "invalid_utf8" };
  }
  try {
    return { ok: true, value: new Reader(text).document() };
  } catch (error) {
    if (error instanceof StrictJsonFailure) return { ok: false, error: error.reason };
    throw error;
  }
}
