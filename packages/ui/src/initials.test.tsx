import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { avatarInitials, firstGrapheme } from "./initials";
import { Avatar } from "./primitives";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Runs the cases with Intl.Segmenter present, then with it removed (older WebViews). */
const engines: [string, () => void][] = [
  ["with Intl.Segmenter", () => {}],
  [
    "without Intl.Segmenter",
    () => {
      const { Segmenter: _gone, ...rest } = Intl as typeof Intl & { Segmenter?: unknown };
      vi.stubGlobal("Intl", rest);
    },
  ],
];

describe.each(engines)("avatarInitials %s", (_name, setup) => {
  it("takes the first and last words of Vietnamese names, keeping their marks", () => {
    setup();
    expect(avatarInitials("Nguyễn Minh")).toBe("NM");
    expect(avatarInitials("Trần Thị Mai")).toBe("TM");
    expect(avatarInitials("Đặng")).toBe("Đ");
    expect(avatarInitials("đặng văn ánh")).toBe("ĐÁ");
    expect(avatarInitials("ánh")).toBe("Á");
  });

  it("gives the same initial for decomposed and precomposed input", () => {
    setup();
    // "Ánh" written as A + combining acute (NFD), as some keyboards and pasted text produce.
    expect(avatarInitials("A\u0301nh")).toBe("Á");
    expect(avatarInitials("Ê\u0303 Minh")).toBe("ỄM");
    expect(avatarInitials("Nguyê\u0303n Minh")).toBe(avatarInitials("Nguyễn Minh"));
  });

  it("keeps an emoji whole, including joined and skin-toned ones", () => {
    setup();
    expect(avatarInitials("👩‍💻 Lan")).toBe("👩‍💻L");
    expect(avatarInitials("👍🏽")).toBe("👍🏽");
    expect(avatarInitials("🇻🇳 Team")).toBe("🇻🇳T");
  });

  it("skips punctuation and falls back to ? for empty names", () => {
    setup();
    expect(avatarInitials("")).toBe("?");
    expect(avatarInitials("   ")).toBe("?");
    expect(avatarInitials("- —")).toBe("?");
    expect(avatarInitials("(Bot) Setup Concierge")).toBe("BC");
    expect(avatarInitials("  minh  ")).toBe("M");
  });
});

describe("firstGrapheme", () => {
  it("uses Intl.Segmenter when present", () => {
    expect(typeof Intl.Segmenter).toBe("function");
    expect(firstGrapheme("e\u0301x")).toBe("e\u0301");
  });

  it("falls back without splitting a combining mark when Intl.Segmenter is missing", () => {
    const { Segmenter: _gone, ...rest } = Intl as typeof Intl & { Segmenter?: unknown };
    vi.stubGlobal("Intl", rest);
    expect((globalThis.Intl as { Segmenter?: unknown }).Segmenter).toBeUndefined();
    expect(firstGrapheme("e\u0301x")).toBe("e\u0301");
    expect(firstGrapheme("Ư\u0303a")).toBe("Ư\u0303");
  });
});

describe("Avatar", () => {
  it("shows grapheme-safe initials for people and agents", () => {
    expect(renderToStaticMarkup(<Avatar name="Nguyễn Minh" />)).toBe('<span class="av" aria-hidden="true">NM</span>');
    expect(renderToStaticMarkup(<Avatar name="Setup Concierge" kind="agent" label="Setup Concierge" />)).toBe(
      '<span class="av av-a" role="img" aria-label="Setup Concierge">SC</span>',
    );
  });
});
