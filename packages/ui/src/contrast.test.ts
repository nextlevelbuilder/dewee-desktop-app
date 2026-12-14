import { describe, expect, it } from "vitest";
import css from "./tokens.css?raw";

type Rgb = [number, number, number];

/** Linear sRGB from OKLCH (Björn Ottosson's OKLab matrices), clamped to the sRGB gamut. */
function oklchToLinear(l: number, c: number, h: number): Rgb {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l3 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m3 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s3 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return [
    clamp(4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3),
    clamp(-1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3),
    clamp(-0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3),
  ];
}

const WHITE: Rgb = [1, 1, 1];
const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
function contrast(x: Rgb, y: Rgb): number {
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Body of the first rule whose selector is exactly `selector`. */
function block(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`No rule for ${selector}`);
  return css.slice(start, css.indexOf("}", start));
}

function parseOklch(value: string): Rgb {
  const m = /oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/.exec(value);
  if (!m) throw new Error(`Not an oklch() colour: ${value}`);
  return oklchToLinear(Number(m[1]), Number(m[2]), Number(m[3]));
}

function token(scope: string, name: string): Rgb {
  const m = new RegExp(`--${name}: ([^;]+);`).exec(block(scope));
  if (!m?.[1]) throw new Error(`No --${name} in ${scope}`);
  return parseOklch(m[1]);
}

const LIGHT = ":root";
const DARK = '[data-theme="dark"]';
const darkPrimaryFill = () => {
  const m = /background: ([^;]+);/.exec(block('[data-theme="dark"] .btn-p'));
  if (!m?.[1]) throw new Error("No dark .btn-p fill");
  return parseOklch(m[1]);
};

describe("filled and coloured buttons keep readable text (WCAG AA, 4.5:1)", () => {
  const cases: [string, () => number][] = [
    ["light .btn-p: white on --accent", () => contrast(WHITE, token(LIGHT, "accent"))],
    ["dark .btn-p: white on its dark fill", () => contrast(WHITE, darkPrimaryFill())],
    ["light .btn-ok: white on --success-fill", () => contrast(WHITE, token(LIGHT, "success-fill"))],
    ["dark .btn-ok: white on --success-fill", () => contrast(WHITE, token(DARK, "success-fill"))],
    ["light .btn-d: --danger on --paper", () => contrast(token(LIGHT, "danger"), token(LIGHT, "paper"))],
    ["light .btn-d: --danger on --surface", () => contrast(token(LIGHT, "danger"), token(LIGHT, "surface"))],
    ["dark .btn-d: --danger on --paper", () => contrast(token(DARK, "danger"), token(DARK, "paper"))],
    ["dark .btn-d: --danger on --surface", () => contrast(token(DARK, "danger"), token(DARK, "surface"))],
    ["light switched-off: --ink-3 on --paper-2", () => contrast(token(LIGHT, "ink-3"), token(LIGHT, "paper-2"))],
    ["dark switched-off: --ink-3 on --paper-2", () => contrast(token(DARK, "ink-3"), token(DARK, "paper-2"))],
    ["light .sysbanner.bad: --danger-ink on --danger-soft", () => contrast(token(LIGHT, "danger-ink"), token(LIGHT, "danger-soft"))],
    ["dark .sysbanner.bad: --danger-ink on --danger-soft", () => contrast(token(DARK, "danger-ink"), token(DARK, "danger-soft"))],
  ];
  it.each(cases)("%s", (_name, ratio) => {
    expect(ratio()).toBeGreaterThanOrEqual(4.5);
  });

  it("writes error banners in --danger-ink, with margin above AA in light", () => {
    expect(block(".sysbanner.bad")).toContain("color: var(--danger-ink)");
    expect(contrast(token(LIGHT, "danger-ink"), token(LIGHT, "danger-soft"))).toBeGreaterThanOrEqual(5.5);
  });

  it("uses the success fill and white text on .btn-ok", () => {
    const rules = css.match(/\n\.btn-ok \{[^}]*\}/g) ?? [];
    expect(rules.join("")).toContain("background: var(--success-fill)");
    expect(rules.join("")).toContain("color: #fff");
  });
});

describe("selected segment is marked by weight and a 3:1 ring, not colour alone", () => {
  it("bolds the selected segment and rings it with --ink-3", () => {
    const rule = block(".seg-on");
    expect(rule).toContain("font-weight: 600");
    expect(rule).toMatch(/box-shadow:[^;]*inset 0 0 0 1px var\(--ink-3\)/);
  });

  it("no other rule for the selected segment drops the weight or the ring", () => {
    // Every rule whose selector names .seg-on, including ones nested in @media or scoped to a theme.
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /\.seg-on\b/.test(m[1] as string)).map((m) => m[2] as string);
    expect(rules.length).toBeGreaterThan(0);
    for (const body of rules) {
      for (const weight of body.matchAll(/font-weight:\s*([^;]+);/g)) expect(weight[1]?.trim()).toBe("600");
      for (const shadow of body.matchAll(/box-shadow:\s*([^;]+);/g)) expect(shadow[1]).toMatch(/inset 0 0 0 1px var\(--ink-3\)/);
      expect(body).not.toMatch(/font:\s/);
    }
  });

  // WCAG 1.4.11: the ring is a state indicator, so it needs 3:1 against both its neighbours.
  const pairs: [string, string, string][] = [
    ["light ring on the selected fill", LIGHT, "surface"],
    ["light ring on the track", LIGHT, "paper-2"],
    ["dark ring on the selected fill", DARK, "surface"],
    ["dark ring on the track", DARK, "paper-2"],
  ];
  it.each(pairs)("%s keeps 3:1", (_name, scope, against) => {
    expect(contrast(token(scope, "ink-3"), token(scope, against))).toBeGreaterThanOrEqual(3);
  });
});

describe("the radio form of the segmented control shows keyboard focus", () => {
  it("rings the segment whose hidden radio has keyboard focus, as every other control is ringed", () => {
    const ring = (body: string) => [/outline: ([^;]+);/.exec(body)?.[1], /outline-offset: ([^;]+);/.exec(body)?.[1]];
    const global = ring(block(":focus-visible"));
    expect(global).toEqual(["2px solid var(--accent)", "2px"]);
    expect(ring(block(".seg > label:has(input:focus-visible)"))).toEqual(global);
  });

  it("clips the hidden radio, so its own outline cannot show and the segment's ring is the only one", () => {
    expect(block(".sr")).toContain("clip: rect(0 0 0 0)");
    expect(block(".sr")).toContain("overflow: hidden");
  });
});

describe("the AI-presence accent is its own token set, readable in both themes", () => {
  const themes: [string, string][] = [
    ["light", LIGHT],
    ["dark", DARK],
  ];
  const grounds = ["paper", "paper-2", "surface", "accent-ai-soft"];

  describe.each(themes)("%s", (_theme, scope) => {
    it.each(grounds)("--accent-ai-ink text keeps 4.5:1 on --%s", (ground) => {
      expect(contrast(token(scope, "accent-ai-ink"), token(scope, ground))).toBeGreaterThanOrEqual(4.5);
    });
    it.each(grounds)("--accent-ai indicator keeps 3:1 on --%s", (ground) => {
      expect(contrast(token(scope, "accent-ai"), token(scope, ground))).toBeGreaterThanOrEqual(3);
    });
    it("is a colour of its own, not an alias of the generic --accent", () => {
      expect(block(scope)).not.toMatch(/--accent-ai[a-z-]*: var\(/);
      expect(token(scope, "accent-ai")).not.toEqual(token(scope, "accent"));
    });
  });

  // An agent avatar may also carry a hue (`.av-a.av-g`, `.av-a.av-o`): the hue's fill and
  // ink win, and the --accent-ai ring sits on that fill, so the ring must stand out from it.
  const fill = (selector: string) => {
    const m = /background: ([^;]+);/.exec(block(selector));
    if (!m?.[1]) throw new Error(`No fill in ${selector}`);
    return parseOklch(m[1]);
  };
  it.each([
    ["light .av-g", LIGHT, ".av-g"],
    ["light .av-o", LIGHT, ".av-o"],
    ["dark .av-g", DARK, '[data-theme="dark"] .av-g'],
    ["dark .av-o", DARK, '[data-theme="dark"] .av-o'],
  ])("%s: the --accent-ai ring keeps 3:1 on the fill", (_label, scope, selector) => {
    expect(contrast(token(scope, "accent-ai"), fill(selector))).toBeGreaterThanOrEqual(3);
  });
  it("draws agent avatars in the AI-presence tokens, not the generic accent", () => {
    const rule = block(".av-a");
    expect(rule).toContain("background: var(--accent-ai-soft)");
    expect(rule).toContain("color: var(--accent-ai-ink)");
    expect(rule).toContain("var(--accent-ai)");
    expect(rule).not.toMatch(/var\(--accent(-ink|-soft|-contrast)?\)/);
  });
});
