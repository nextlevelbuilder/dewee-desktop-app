import { describe, expect, it } from "vitest";
import { parseStrictJson } from "./strict-json";

const read = (text: string) => parseStrictJson(new TextEncoder().encode(text));

describe("strict signed-payload JSON", () => {
  it("reads what JSON.parse reads for plain I-JSON", () => {
    const text = '{"a":[1,-2,0,true,false,null,"x\\u00e9\\n\\"\\ud83d\\ude00"],"b":{},"c":[], "d" : { "e" : 9007199254740991 }}';
    expect(read(text)).toEqual({ ok: true, value: JSON.parse(text) });
  });

  it("refuses a duplicate member name at any depth", () => {
    expect(read('{"test":true,"test":false}')).toEqual({ ok: false, error: "duplicate_member" });
    expect(read('{"a":{"b":1,"b":1}}')).toEqual({ ok: false, error: "duplicate_member" });
    expect(read('[{"a":1},{"a":2}]').ok).toBe(true);
  });

  it("refuses a leading byte order mark", () => {
    expect(parseStrictJson(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toEqual({ ok: false, error: "byte_order_mark" });
  });

  it("refuses numbers that are not plain safe integers", () => {
    for (const text of ['{"v":1.0e0}', '{"v":1.0}', '{"v":1e3}', '{"v":-0}', '{"v":9007199254740992}', '{"v":0.5}']) {
      expect([text, read(text)]).toEqual([text, { ok: false, error: "number_not_integer" }]);
    }
  });

  it("refuses invalid UTF-8, unpaired surrogate escapes and malformed JSON", () => {
    expect(parseStrictJson(new Uint8Array([0x22, 0xff, 0x22]))).toEqual({ ok: false, error: "invalid_utf8" });
    for (const text of [
      '"\\ud800"',
      '"\\udc00x"',
      "{",
      '{"a":1,}',
      "[1,]",
      "01",
      "+1",
      "'a'",
      '{"a" 1}',
      '"\t"',
      "tru",
      "1 2",
      '"\\x"',
      "",
    ]) {
      expect([text, read(text)]).toEqual([text, { ok: false, error: "invalid_json" }]);
    }
  });

  it("caps nesting depth without throwing", () => {
    expect(read(`${"[".repeat(64)}${"]".repeat(64)}`).ok).toBe(true);
    expect(read(`${"[".repeat(100_000)}${"]".repeat(100_000)}`)).toEqual({ ok: false, error: "too_deep" });
  });

  it("keeps a __proto__ member as data and never changes a prototype", () => {
    const result = read('{"__proto__":{"polluted":true},"constructor":1}');
    expect(result.ok).toBe(true);
    if (result.ok) {
      const value = result.value as Record<string, unknown>;
      expect(Object.keys(value)).toEqual(["__proto__", "constructor"]);
      expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    }
  });
});
