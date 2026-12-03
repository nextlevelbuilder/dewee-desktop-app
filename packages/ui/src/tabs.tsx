import { type KeyboardEvent, type ReactNode, useRef } from "react";

export interface TabItem<T extends string> {
  id: T;
  label: ReactNode;
  /** Optional count or marker after the label. */
  badge?: ReactNode;
}

/** Element ids that tie a tab to its panel; give the panel `tabPanelProps(idPrefix, id)`. */
export const tabId = (prefix: string, id: string) => `${prefix}-tab-${id}`;
export const panelId = (prefix: string, id: string) => `${prefix}-panel-${id}`;

export function tabPanelProps(prefix: string, id: string) {
  return { id: panelId(prefix, id), role: "tabpanel" as const, "aria-labelledby": tabId(prefix, id), tabIndex: 0 };
}

/**
 * The tab a key moves to in a tab list of `count` tabs with `index` selected (WAI-ARIA tabs):
 * Left/Right wrap, Home/End jump. Left and Right follow the reading direction, so in a
 * right-to-left list Left moves to the next tab. Undefined for any other key and for keys
 * pressed with Alt, Ctrl, Meta or Shift, which belong to the browser and the system
 * (Alt+Left is Back). The caller wraps the index.
 */
export function rovingTarget(e: KeyboardEvent<Element>, index: number, count: number): number | undefined {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return undefined;
  const step = isRightToLeft(e.currentTarget) ? -1 : 1;
  const keys: Record<string, number> = { ArrowRight: index + step, ArrowLeft: index - step, Home: 0, End: count - 1 };
  return keys[e.key];
}

/**
 * Reading direction of a tab list. The computed `direction` covers `dir="auto"` and CSS
 * `direction: rtl`; the nearest `dir` attribute is the fallback where no style is computed.
 */
function isRightToLeft(el: Element): boolean {
  if (el.ownerDocument.defaultView?.getComputedStyle(el).direction === "rtl") return true;
  return el.closest("[dir]")?.getAttribute("dir")?.toLowerCase() === "rtl";
}

/**
 * Tab list with roving focus (WAI-ARIA tabs, automatic activation): only the selected
 * tab is in the Tab order; Left/Right wrap, Home/End jump, and moving selects.
 */
export function Tabs<T extends string>({
  label,
  idPrefix,
  tabs,
  value,
  onChange,
}: {
  label: string;
  idPrefix: string;
  tabs: readonly TabItem<T>[];
  value: T;
  /** Not an inference site, so a `useState` setter of the id union fits. */
  onChange(id: NoInfer<T>): void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const select = (i: number) => {
    const next = tabs[(i + tabs.length) % tabs.length];
    if (!next) return;
    onChange(next.id);
    listRef.current?.ownerDocument.getElementById(tabId(idPrefix, next.id))?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = rovingTarget(
      e,
      tabs.findIndex((t) => t.id === value),
      tabs.length,
    );
    if (target === undefined) return;
    e.preventDefault();
    select(target);
  };
  return (
    <div ref={listRef} role="tablist" aria-label={label} className="tabs" onKeyDown={onKey}>
      {tabs.map((t) => {
        const selected = t.id === value;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={tabId(idPrefix, t.id)}
            aria-selected={selected}
            aria-controls={panelId(idPrefix, t.id)}
            tabIndex={selected ? 0 : -1}
            className={selected ? "tab on" : "tab"}
            onClick={() => onChange(t.id)}
          >
            {t.label}
            {t.badge !== undefined && <span className="tab-badge">{t.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}
