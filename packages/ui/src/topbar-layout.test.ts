import { describe, expect, it } from "vitest";
import css from "./tokens.css?raw";

/** The body of every `@media <query> { … }` block, matched by brace depth. */
function mediaBodies(source: string, query: string): string[] {
  const bodies: string[] = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(`@media ${query} {`, from);
    if (at < 0) return bodies;
    const open = source.indexOf("{", at);
    let depth = 1;
    let i = open + 1;
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") depth--;
    }
    bodies.push(source.slice(open + 1, i - 1));
    from = i;
  }
}

/** Top-level rules only: the stylesheet with every `@…{…}` block removed. */
function withoutAtRules(source: string): string {
  let out = "";
  let depth = 0;
  let inAt = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (!inAt && depth === 0 && ch === "@") inAt = true;
    if (inAt) {
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) inAt = false;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Declarations of every rule in `scope` whose selector list includes `selector`, later rules winning. */
function declarations(scope: string, selector: string): Record<string, string> {
  const found: Record<string, string> = {};
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = rule.exec(scope); m; m = rule.exec(scope)) {
    const selectors = (m[1] ?? "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split(",")
      .map((s) => s.trim());
    if (!selectors.includes(selector)) continue;
    for (const decl of (m[2] ?? "").split(";")) {
      const [prop, ...value] = decl.split(":");
      if (prop?.trim() && value.length) found[prop.trim()] = value.join(":").trim();
    }
  }
  return found;
}

const base = withoutAtRules(css);
const narrow = mediaBodies(css, "(max-width: 767px)").join("\n");

const visuallyHidden = (d: Record<string, string>) => d.position === "absolute" && d.width === "1px" && d.overflow === "hidden";

// jsdom has no layout, so the top bar's no-overflow contract is pinned here; a real
// browser check at 390, 768, 1024 and 1440px confirms the result.
describe("top bar layout contract", () => {
  it("keeps every item at its size except the workspace switcher, which truncates", () => {
    expect(declarations(base, ".topbar > *")["flex-shrink"]).toBe("0");
    expect(declarations(base, ".topbar > .topbar-ws")).toMatchObject({ flex: "0 1 auto", "min-width": "0" });
    expect(declarations(base, ".topbar-ws .menu-wrap")).toMatchObject({ "min-width": "0", "max-width": "100%" });
    expect(declarations(base, ".topbar .ws")).toMatchObject({ "min-width": "0", "max-width": "100%" });
    expect(declarations(base, ".ws-name")).toMatchObject({ overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" });
  });

  it("collapses search to its button and hides status text and the bell below 768px", () => {
    expect(declarations(narrow, ".searchbox").flex).toBe("none");
    expect(visuallyHidden(declarations(narrow, ".searchbox .grow"))).toBe(true);
    expect(declarations(narrow, ".searchbox .kbd").display).toBe("none");
    expect(visuallyHidden(declarations(narrow, ".topbar .conn-label"))).toBe(true);
    expect(declarations(narrow, ".topbar .bell").display).toBe("none");
    expect(declarations(narrow, ".brand b").display).toBe("none");
  });
});
