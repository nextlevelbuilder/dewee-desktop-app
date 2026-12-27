import { describe, expect, it } from "vitest";
import css from "./tokens.css?raw";

/** The selectors and declarations of the rule that ends with `scroll-behavior: auto`, one per way to ask. */
const rules = [...css.matchAll(/([^{}]*)\{([^{}]*scroll-behavior: auto !important;[^{}]*)\}/g)].map(([, selector, body]) => ({
  selectors: (selector as string)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(",")
    .map((s) => s.trim()),
  body: body as string,
}));

describe("reduced motion", () => {
  it("stops animations, transitions and smooth scrolling, on pseudo-elements too", () => {
    expect(rules).toHaveLength(2);
    expect(rules[0]?.selectors).toEqual(["*", "*::before", "*::after"]);
    const own = '[data-motion="reduce"]';
    expect(rules[1]?.selectors).toEqual([own, `${own} *`, `${own} *::before`, `${own} *::after`]);
    for (const { body } of rules) {
      expect(body).toContain("animation: none !important;");
      expect(body).toContain("transition: none !important;");
    }
  });
});
