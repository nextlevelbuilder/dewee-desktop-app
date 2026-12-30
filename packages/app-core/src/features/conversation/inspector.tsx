import { ariaKeyShortcut, formatShortcut, Icon, type TabItem, Tabs, tabPanelProps } from "@dewee/ui";
import { type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import { useRuntime, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { bindingMatches, GLOBAL_SHORTCUTS } from "../../shell/shortcut-registry";
import { inspectorMessages } from "./inspector-messages";
import { StepsResizeHandle, useDockedWidth } from "./steps-panel-resize";

/** Whether the panel covers the whole conversation. Kept while the app runs, never stored. */
export const useInspectorExpanded = create<{ expanded: boolean }>(() => ({ expanded: false }));

/** A text field that already holds something; Escape there must not throw the panel away. */
export function holdsText(target: EventTarget | null): boolean {
  return (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value !== "";
}

/** Escape anywhere on the screen closes the panel, unless something above it or an input method has it. */
export function usePanelEscape(close: () => void, keepText = false) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e) || (keepText && holdsText(e.target))) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, keepText]);
}

/** Opens or closes the side panel from the keyboard. Nothing happens under a dialog. */
export function useInspectorShortcut(toggle: () => void) {
  const { platform } = useRuntime();
  const latest = useRef(toggle);
  latest.current = toggle;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const bound = [GLOBAL_SHORTCUTS.inspector, GLOBAL_SHORTCUTS.inspectorWeb].some((b) => bindingMatches(e, b, platform));
      if (!bound || isComposingKey(e) || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      latest.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [platform]);
}

/**
 * While the panel covers the conversation, what it hides takes no focus and is not read out.
 * Only what this set is lifted again: a screen may already have made a part inert itself.
 */
function useHideBeside(panel: RefObject<HTMLElement | null>, hide: boolean) {
  useLayoutEffect(() => {
    const el = panel.current;
    if (!hide || !el?.parentElement) return;
    const set = [...el.parentElement.children].filter((c) => c !== el && !c.hasAttribute("inert"));
    for (const c of set) c.setAttribute("inert", "");
    return () => {
      for (const c of set) c.removeAttribute("inert");
    };
  }, [panel, hide]);
}

export interface InspectorTabs<M extends string> {
  items: readonly TabItem<M>[];
  value: M;
  onChange(mode: M): void;
}

/**
 * The one panel at the conversation's right side, whatever it shows: docked and resizable on
 * wide windows, over the conversation on narrower ones, and expandable to cover it. With more
 * than one view to show, its header offers them as tabs.
 */
export function Inspector<M extends string>({
  title,
  label,
  tabs,
  className,
  closeLabel,
  resizeLabel,
  closeRef,
  onClose,
  onKeyDown,
  panelRef,
  children,
}: {
  title: string;
  /** The panel's accessible name, where it is not the title. */
  label?: string;
  tabs?: InspectorTabs<M>;
  className?: string;
  closeLabel: string;
  resizeLabel?: string;
  closeRef?: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  onKeyDown?(e: KeyboardEvent): void;
  panelRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const t = useT(inspectorMessages);
  const id = useId();
  const titleId = useId();
  const tabsId = useId();
  const own = useRef<HTMLElement>(null);
  const ref = panelRef ?? own;
  const expanded = useInspectorExpanded((s) => s.expanded);
  const { width, max } = useDockedWidth(ref, !expanded);
  useHideBeside(ref, expanded);
  // A panel that went away, closed or left behind, opens docked the next time.
  useEffect(() => () => useInspectorExpanded.setState({ expanded: false }), []);
  const tabbed = tabs && tabs.items.length > 1;
  const expandLabel = t(expanded ? "dock" : "expand");
  return (
    <aside
      ref={ref}
      id={id}
      className={["cv-inspector", expanded && "expanded", className].filter(Boolean).join(" ")}
      // A variable, so the narrower sizes in conversation.css can take over.
      style={{ "--inspector-w": `${width}px` } as CSSProperties}
      aria-label={label}
      aria-labelledby={label ? undefined : titleId}
      onKeyDown={onKeyDown}
    >
      {!expanded && <StepsResizeHandle panelId={id} width={width} max={max} label={resizeLabel ?? t("resize")} />}
      <div className="apphead cv-inspector-head">
        {tabbed ? (
          <div className="grow cv-inspector-tabs">
            <h2 id={titleId} className="sr">
              {title}
            </h2>
            <Tabs label={t("views")} idPrefix={tabsId} tabs={tabs.items} value={tabs.value} onChange={tabs.onChange} />
          </div>
        ) : (
          <h2 id={titleId} className="s13 grow nr-truncate" style={{ margin: 0 }}>
            {title}
          </h2>
        )}
        <button
          type="button"
          className="btn-g cv-inspector-expand"
          aria-label={expandLabel}
          aria-pressed={expanded}
          title={expandLabel}
          onClick={() => useInspectorExpanded.setState({ expanded: !expanded })}
        >
          <Icon name="expand" size={16} />
        </button>
        <button
          ref={closeRef}
          type="button"
          className="btn-g"
          data-inspector-close=""
          aria-label={closeLabel}
          aria-keyshortcuts={ariaKeyShortcut("Esc")}
          title={`${closeLabel} (${formatShortcut("Esc")})`}
          onClick={onClose}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
      {tabbed ? (
        <div {...tabPanelProps(tabsId, tabs.value)} className="cv-inspector-body">
          {children}
        </div>
      ) : (
        <div className="cv-inspector-body">{children}</div>
      )}
    </aside>
  );
}
