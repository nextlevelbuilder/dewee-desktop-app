import { useEffect, useState } from "react";

/** Design token groups shown on the reference page (CSS custom property names without "--"). */
export const TOKEN_GROUPS = {
  paperInk: ["paper", "paper-2", "paper-3", "surface", "ink", "ink-2", "ink-3", "rule"],
  accentState: ["accent", "accent-soft", "bronze", "seal", "success", "warning", "danger"],
  inkSoft: ["accent-ink", "bronze-ink", "rule-strong", "success-ink", "warning-ink", "success-soft", "warning-soft", "danger-soft"],
} as const;

/** Brand aliases used by the design for some tokens. */
const ALIAS: Record<string, string> = { accent: "iris", "accent-soft": "iris-soft" };

function readTokens(names: readonly string[]): Record<string, string> {
  const style = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement) : null;
  return Object.fromEntries(names.map((n) => [n, style?.getPropertyValue(`--${n}`).trim() ?? ""]));
}

/** Current theme from <html data-theme>, updated when it changes. */
const readTheme = (): "light" | "dark" => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

export function useDocumentTheme(): "light" | "dark" {
  const read = readTheme;
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/** Swatches with each token's live computed value, re-read when the theme changes. */
export function Swatches({
  names,
  theme,
  extra,
}: {
  names: readonly string[];
  theme: string;
  extra?: { label: string; className: string };
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: theme changes the computed values
  useEffect(() => setValues(readTokens(names)), [names, theme]);
  return (
    <div className="st-swatches">
      {names.map((n) => (
        <div key={n} style={{ minWidth: 0 }}>
          <div className="st-swatch" style={{ background: `var(--${n})` }} />
          <div className="mono small" style={{ marginTop: 4 }}>
            {ALIAS[n] ?? n}
          </div>
          <div className="mono small muted" style={{ overflowWrap: "anywhere", fontSize: 10 }}>
            {values[n] || `--${n}`}
          </div>
        </div>
      ))}
      {extra && (
        <div style={{ minWidth: 0 }}>
          <div className={`st-swatch ${extra.className}`} />
          <div className="mono small" style={{ marginTop: 4 }}>
            highlight
          </div>
          <div className="mono small muted" style={{ fontSize: 10 }}>
            {extra.label}
          </div>
        </div>
      )}
    </div>
  );
}
