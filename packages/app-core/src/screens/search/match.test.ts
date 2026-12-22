import { describe, expect, it } from "vitest";
import { findMatch, fold, highlight, snippet } from "./match";

describe("search matching", () => {
  it("folds Vietnamese diacritics and đ", () => {
    expect(fold("Báo GIÁ Đắc")).toBe("bao gia dac");
    expect(fold("Tết")).toHaveLength(3);
  });

  it("folds an emoji to one character of its own", () => {
    expect(fold("🎉a")).toHaveLength(2);
    expect(findMatch("done 🎉", "🎈")).toBe(-1);
    expect(findMatch("done 🎉", "🎉")).toBe(5);
  });

  it("finds queries with or without diacritics", () => {
    expect(findMatch("soạn báo giá nhập thêm", "bao gia")).toBe(5);
    expect(findMatch("soạn báo giá nhập thêm", "báo giá")).toBe(5);
    expect(findMatch("soạn báo giá", "   ")).toBe(-1);
    expect(findMatch("kho hàng", "quote")).toBe(-1);
  });

  it("highlights every occurrence on the original text", () => {
    expect(highlight("Báo giá và báo giá", "bao gia")).toEqual([
      { text: "Báo giá", hit: true },
      { text: " và ", hit: false },
      { text: "báo giá", hit: true },
    ]);
    expect(highlight("abc", "")).toEqual([{ text: "abc", hit: false }]);
  });

  it("trims long text around the match", () => {
    const long = `${"x ".repeat(40)}báo giá${" y".repeat(40)}`;
    const s = snippet(long, "bao gia", 10);
    expect(s.startsWith("…")).toBe(true);
    expect(s.endsWith("…")).toBe(true);
    expect(s).toContain("báo giá");
  });
});
