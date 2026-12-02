import { describe, expect, it } from "vitest";
import css from "./tokens.css?raw";

const COMPACT = ':root[data-density="compact"]';
const DENSITY_TOKENS = [
  "--space-card-y",
  "--space-card-x",
  "--space-row-y",
  "--space-row-x",
  "--space-cell-y",
  "--space-cell-x",
  "--space-message",
  "--space-message-tight",
] as const;

/** Body of the first rule whose selector is exactly `selector`, searched from `from`. */
function block(selector: string, from = 0): string {
  const start = css.indexOf(`\n${selector} {`, from);
  if (start < 0) throw new Error(`No rule for ${selector}`);
  return css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
}

/** Custom properties declared in a rule body. */
function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1] as string, (m[2] as string).trim());
  return out;
}

const px = (value: string | undefined): number => {
  const m = /^(\d+(?:\.\d+)?)px$/.exec(value ?? "");
  if (!m) throw new Error(`Not a px length: ${value}`);
  return Number(m[1]);
};

const comfortable = declarations(block(":root"));
const compact = declarations(block(COMPACT));

describe("density tokens", () => {
  it("defines every spacing token for Comfortable, the default", () => {
    for (const token of DENSITY_TOKENS) expect(px(comfortable.get(token)), token).toBeGreaterThan(0);
    expect(comfortable.get("--row-min-height")).toBe("auto");
  });

  it("keeps today's Comfortable spacing", () => {
    expect(Object.fromEntries(DENSITY_TOKENS.map((t) => [t, comfortable.get(t)]))).toEqual({
      "--space-card-y": "14px",
      "--space-card-x": "16px",
      "--space-row-y": "8px",
      "--space-row-x": "10px",
      "--space-cell-y": "10px",
      "--space-cell-x": "14px",
      "--space-message": "16px",
      "--space-message-tight": "12px",
    });
  });

  it("Compact overrides every spacing token and is never looser", () => {
    for (const token of DENSITY_TOKENS) expect(px(compact.get(token)), token).toBeLessThanOrEqual(px(comfortable.get(token)));
    const tighter = DENSITY_TOKENS.filter((t) => px(compact.get(t)) < px(comfortable.get(t)));
    expect(tighter.length).toBeGreaterThanOrEqual(DENSITY_TOKENS.length - 1);
  });

  it("Compact switches tokens only: no colours, no properties other than density tokens", () => {
    const body = block(COMPACT);
    const props = [...body.matchAll(/([\w-]+)\s*:/g)].map((m) => m[1]);
    expect(props.length).toBeGreaterThan(0);
    for (const prop of props) expect(DENSITY_TOKENS).toContain(prop);
  });

  it("is applied through tokens, never per-screen density selectors", () => {
    const mentions = [...css.matchAll(/^([^{}\n]*data-density[^{}\n]*)\{/gm)].map((m) => (m[1] as string).trim());
    expect(mentions).toEqual([COMPACT]);
  });

  it("keeps touch rows at least 44px in both densities", () => {
    const media = css.indexOf("@media (pointer: coarse)");
    expect(media).toBeGreaterThan(0);
    // The floor sits on :root, which both densities share; Compact never sets its own.
    const touch = declarations(block("  :root", media));
    expect(px(touch.get("--row-min-height"))).toBeGreaterThanOrEqual(44);
    expect(compact.has("--row-min-height")).toBe(false);
  });

  it("drives cards, list rows and table cells from the tokens", () => {
    expect(block(".pad")).toContain("padding: var(--space-card-y) var(--space-card-x)");
    expect(block(".list-i")).toContain("padding: var(--space-row-y) var(--space-row-x)");
    expect(block(".list-i")).toContain("min-height: var(--row-min-height)");
    expect(block(".tbl th")).toContain("padding: var(--space-cell-y) var(--space-cell-x)");
    expect(block(".tbl td")).toContain("padding: var(--space-cell-y) var(--space-cell-x)");
  });

  it("does not change with the theme", () => {
    for (const token of [...DENSITY_TOKENS, "--row-min-height"]) {
      expect(declarations(block('[data-theme="dark"]')).has(token), token).toBe(false);
    }
  });
});
