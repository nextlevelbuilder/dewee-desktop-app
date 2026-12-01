import { describe, expect, it } from "vitest";

// Both app entry documents and every UI stylesheet, loaded as text at test time.
const sources = import.meta.glob<string>(
  ["../../../../apps/web/index.html", "../../../../apps/desktop/index.html", "../*.css", "./*.css"],
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
);

const FONT_CDN =
  /fonts\.(googleapis|gstatic)\.com|use\.typekit\.net|fonts\.bunny\.net|fonts\.cdnfonts\.com|cdn\.jsdelivr\.net\/(npm\/)?@?fontsource/i;

describe("self-hosted fonts", () => {
  it("scans both app entry documents and the UI stylesheets", () => {
    const files = Object.keys(sources);
    expect(files.some((f) => f.endsWith("apps/web/index.html"))).toBe(true);
    expect(files.some((f) => f.endsWith("apps/desktop/index.html"))).toBe(true);
    expect(files.some((f) => f.endsWith("fonts.css"))).toBe(true);
    expect(files.some((f) => f.endsWith("tokens.css"))).toBe(true);
    for (const [file, text] of Object.entries(sources)) expect(text.length, file).toBeGreaterThan(100);
  });

  it("never references a font CDN", () => {
    for (const [file, text] of Object.entries(sources)) expect({ file, cdn: FONT_CDN.test(text) }).toEqual({ file, cdn: false });
  });

  it("declares every design family with swap and Vietnamese coverage", () => {
    const css = Object.entries(sources).find(([f]) => f.endsWith("fonts.css"))?.[1] ?? "";
    const faces = css.split("@font-face").slice(1);
    for (const family of ["Be Vietnam Pro", "Newsreader", "JetBrains Mono", "Ms Madi"]) {
      const own = faces.filter((f) => f.includes(`font-family: "${family}"`));
      expect(own.length, family).toBeGreaterThan(0);
      expect(
        own.every((f) => f.includes("font-display: swap")),
        family,
      ).toBe(true);
      expect(
        own.some((f) => f.includes("U+1EA0-1EF9")),
        `${family} Vietnamese subset`,
      ).toBe(true);
      expect(
        own.every((f) => !/url\((["'])?(https?:)?\/\//.test(f)),
        `${family} local only`,
      ).toBe(true);
    }
  });
});
