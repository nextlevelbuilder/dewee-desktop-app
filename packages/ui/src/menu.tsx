import {
  createContext,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

interface MenuContextValue {
  close(returnFocus: boolean): void;
}
const MenuContext = createContext<MenuContextValue | null>(null);

// Disabled items stay focusable so their explanation is discoverable (WAI-ARIA APG).
const ITEM_SELECTOR = '[role="menuitem"],[role="menuitemradio"]';
const itemsIn = (menu: HTMLElement | null) => Array.from(menu?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);

/**
 * Menu button (WAI-ARIA menu pattern). Enter, Space or ArrowDown opens it on the first
 * item, ArrowUp on the last; arrows, Home and End move between items; Escape closes and
 * returns focus to the button; Tab or a click outside closes it. Copy comes from props.
 */
export function Menu({
  label,
  trigger,
  triggerLabel,
  triggerTitle,
  triggerClassName,
  align = "start",
  children,
}: {
  /** Accessible name of the menu itself. */
  label: string;
  /** Visible content of the menu button. */
  trigger: ReactNode;
  /** Accessible name of the menu button when its content is not descriptive. */
  triggerLabel?: string;
  /** Hover text for the menu button, for example the full text of a truncated label. */
  triggerTitle?: string;
  triggerClassName?: string;
  align?: "start" | "end";
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const focusOnOpen = useRef<"first" | "last">("first");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const menuId = useId();

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const list = itemsIn(menuRef.current);
    (focusOnOpen.current === "last" ? list[list.length - 1] : list[0])?.focus();
    const onPointer = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open, close]);

  const openWith = (where: "first" | "last") => {
    focusOnOpen.current = where;
    setOpen(true);
  };

  const onTriggerKey = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openWith("first");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      openWith("last");
    }
  };

  const onMenuKey = (e: ReactKeyboardEvent) => {
    const list = itemsIn(menuRef.current);
    const i = list.indexOf(document.activeElement as HTMLElement);
    const move = (n: number) => {
      e.preventDefault();
      list[(n + list.length) % list.length]?.focus();
    };
    if (e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowUp") move(i < 0 ? list.length - 1 : i - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(list.length - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "Tab") close(false);
  };

  return (
    <span className="menu-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-label={triggerLabel}
        title={triggerTitle}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => (open ? close(false) : openWith("first"))}
        onKeyDown={onTriggerKey}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          className={align === "end" ? "menu card float end" : "menu card float"}
          onKeyDown={onMenuKey}
          tabIndex={-1}
        >
          <MenuContext.Provider value={{ close }}>{children}</MenuContext.Provider>
        </div>
      )}
    </span>
  );
}

/** Selectable entry. `checked` turns it into a radio item (for example the current workspace). */
export function MenuItem({
  onSelect,
  checked,
  disabled,
  hint,
  keepFocus,
  busy,
  children,
}: {
  onSelect(): void;
  checked?: boolean;
  disabled?: boolean;
  /** The item's action is in progress: announced as busy, and selecting it again does nothing. */
  busy?: boolean;
  /** Secondary text such as a region or a keyboard shortcut. */
  hint?: ReactNode;
  /** Do not return focus to the menu button, because the action moves focus itself (dialogs, navigation). */
  keepFocus?: boolean;
  children: ReactNode;
}) {
  const ctx = useContext(MenuContext);
  const select = () => {
    if (disabled || busy) return;
    ctx?.close(!keepFocus);
    onSelect();
  };
  const props = {
    className: "menu-item",
    "aria-disabled": disabled || undefined,
    "aria-busy": busy || undefined,
    onClick: select,
    onKeyDown: (e: ReactKeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select();
      }
    },
  };
  const content = (
    <>
      <span className="menu-check" aria-hidden="true">
        {checked ? "✓" : ""}
      </span>
      <span className="grow">{children}</span>
      {hint && <span className="menu-hint">{hint}</span>}
    </>
  );
  return checked === undefined ? (
    <div role="menuitem" tabIndex={-1} {...props}>
      {content}
    </div>
  ) : (
    <div role="menuitemradio" aria-checked={checked} tabIndex={-1} {...props}>
      {content}
    </div>
  );
}

/** Labelled group of items, for example a radio set. */
export function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is not allowed inside role="menu"; ARIA groups radio items
    <div role="group" aria-labelledby={id}>
      <div id={id} className="menu-label" role="presentation">
        {label}
      </div>
      {children}
    </div>
  );
}

export function MenuSeparator() {
  return <hr className="menu-sep" />;
}

/** Explanation inside a menu (an empty or unavailable state): reachable by arrow keys, never actionable. */
export function MenuNote({ children }: { children: ReactNode }) {
  return (
    <div role="menuitem" aria-disabled="true" tabIndex={-1} className="menu-note">
      {children}
    </div>
  );
}
