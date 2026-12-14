import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { avatarInitials, firstGrapheme } from "./initials";
import { Avatar } from "./primitives";

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Stubs Intl as the real one minus Segmenter, as in older WebViews. Intl's members are not
 * enumerable, so spreading it would leave an empty object; inheriting keeps the rest.
 */
function removeSegmenter() {
  vi.stubGlobal("Intl", Object.assign(Object.create(Intl), { Segmenter: undefined }));
}

/** Runs the cases with Intl.Segmenter present, then with it removed (older WebViews). */
const engines: [string, () => void][] = [
  ["with Intl.Segmenter", () => {}],
  ["without Intl.Segmenter", removeSegmenter],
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
    expect(avatarInitials("(Bot) Setup Concierge")).toBe("SC");
    expect(avatarInitials("(Bot)")).toBe("B");
    expect(avatarInitials("  minh  ")).toBe("M");
  });

  it("leaves out bracketed asides such as (beta), (bot) or (you)", () => {
    setup();
    expect(avatarInitials("Setup Concierge (beta)")).toBe("SC");
    expect(avatarInitials("Nguyễn Minh (you)")).toBe("NM");
    expect(avatarInitials("Minh (on leave)")).toBe("M");
    expect(avatarInitials("Lan [bot]")).toBe("L");
    expect(avatarInitials("Trợ lý (beta")).toBe("TB");
  });
});

describe("firstGrapheme", () => {
  it("uses Intl.Segmenter when present", () => {
    expect(typeof Intl.Segmenter).toBe("function");
    expect(firstGrapheme("e\u0301x")).toBe("e\u0301");
  });

  it("builds one segmenter and reuses it across calls", () => {
    const Real = Intl.Segmenter;
    const made = vi.fn();
    class Counting extends Real {
      constructor(...args: ConstructorParameters<typeof Real>) {
        super(...args);
        made();
      }
    }
    vi.stubGlobal("Intl", Object.assign(Object.create(Intl), { Segmenter: Counting }));
    expect(firstGrapheme("Lan")).toBe("L");
    expect(firstGrapheme("\u0110\u1eb7ng")).toBe("\u0110");
    expect(firstGrapheme("\ud83d\udc69\u200d\ud83d\udcbb x")).toBe("\ud83d\udc69\u200d\ud83d\udcbb");
    expect(made).toHaveBeenCalledTimes(1);
  });

  it("falls back without splitting a combining mark when Intl.Segmenter is missing", () => {
    removeSegmenter();
    expect((globalThis.Intl as { Segmenter?: unknown }).Segmenter).toBeUndefined();
    // Only Segmenter is gone; the rest of Intl is still there.
    expect(typeof globalThis.Intl.Collator).toBe("function");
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
