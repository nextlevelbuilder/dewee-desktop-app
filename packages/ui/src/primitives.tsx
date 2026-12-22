import type { ButtonHTMLAttributes, ReactNode } from "react";
import { createContext, useContext, useEffect, useId, useRef } from "react";
import { isComposingKey } from "./composing-key";
import { avatarInitials } from "./initials";

export type UiLocale = "en" | "vi";

/** UI language for the few strings primitives carry by default. The app provides it from preferences. */
export const UiLocaleContext = createContext<UiLocale>("en");

const DEFAULTS: Record<UiLocale, { demo: string; demoTitle: string }> = {
  en: { demo: "DEMO DATA", demoTitle: "Sample business data for this preview" },
  vi: { demo: "DỮ LIỆU MẪU", demoTitle: "Dữ liệu doanh nghiệp mẫu cho bản xem trước này" },
};

type Tone = "accent" | "ok" | "warn" | "bad" | "neutral";
const chipTone: Record<Tone, string> = {
  accent: "chip",
  ok: "chip chip-ok",
  warn: "chip chip-warn",
  bad: "chip chip-bad",
  neutral: "chip chip-n",
};

/** Status is always label + indicator, never colour alone. */
export function Chip({ tone = "accent", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={chipTone[tone]}>{children}</span>;
}

export function Tag({ bronze, children }: { bronze?: boolean; children: ReactNode }) {
  return <span className={bronze ? "tag tag-b" : "tag"}>{children}</span>;
}

export type Trust = "official" | "community" | "mcp";
export function TrustBadge({ trust, children }: { trust: Trust; children: ReactNode }) {
  const cls = trust === "official" ? "trust off" : trust === "community" ? "trust com" : "trust mcp";
  return <span className={cls}>{children}</span>;
}

type Variant = "primary" | "secondary" | "ghost" | "danger" | "success";
const btnClass: Record<Variant, string> = {
  primary: "btn-p",
  secondary: "btn",
  ghost: "btn-g",
  danger: "btn-d",
  success: "btn-ok",
};
export function Button({
  variant = "secondary",
  small,
  className,
  ...rest
}: { variant?: Variant; small?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const cls = [btnClass[variant], small ? "btn-sm" : "", className ?? ""].filter(Boolean).join(" ");
  return <button type="button" className={cls} {...rest} />;
}

export function Avatar({
  name,
  kind = "person",
  hue,
  small,
  label,
}: {
  name: string;
  kind?: "person" | "agent";
  hue?: "green" | "orange";
  small?: boolean;
  label?: string;
}) {
  const cls = ["av", small ? "av-sm" : "", kind === "agent" ? "av-a" : "", hue === "green" ? "av-g" : "", hue === "orange" ? "av-o" : ""]
    .filter(Boolean)
    .join(" ");
  const initial = avatarInitials(name, useContext(UiLocaleContext));
  return label ? (
    <span className={cls} role="img" aria-label={label}>
      {initial}
    </span>
  ) : (
    <span className={cls} aria-hidden="true">
      {initial}
    </span>
  );
}

export function Card({ children, className, pad = true }: { children: ReactNode; className?: string; pad?: boolean }) {
  return <div className={["card", pad ? "pad" : "", className ?? ""].filter(Boolean).join(" ")}>{children}</div>;
}

/** Visible marker for fixture content. Required on every screen that renders demo data. */
export function DemoBadge({ label, title }: { label?: string; title?: string }) {
  const d = DEFAULTS[useContext(UiLocaleContext)];
  return (
    <span className="demo" title={title ?? d.demoTitle}>
      {label ?? d.demo}
    </span>
  );
}

/**
 * A button that cannot act right now but stays focusable, so keyboard and screen-reader
 * users reach it and hear why (aria-disabled plus a described-by reason). The reason is
 * shown under the button unless `hideReason` is set, in which case it is announced only.
 */
export function ReasonButton({
  reason,
  variant = "secondary",
  small,
  hideReason,
  children,
}: {
  reason: string;
  variant?: Variant;
  small?: boolean;
  hideReason?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const cls = [btnClass[variant], small ? "btn-sm" : ""].filter(Boolean).join(" ");
  return (
    <span className="reason-btn">
      <button type="button" className={cls} aria-disabled="true" aria-describedby={id} title={reason} onClick={(e) => e.preventDefault()}>
        {children}
      </button>
      <span id={id} className={hideReason ? "sr" : "small muted"}>
        {reason}
      </span>
    </span>
  );
}

export function Eyebrow({ children }: { children: ReactNode }) {
  return <div className="eyebrow">{children}</div>;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <span className="kbd">{children}</span>;
}

/** Empty / unavailable / error states: human message plus one next action. */
export function StateNotice({
  title,
  body,
  tone = "neutral",
  action,
}: {
  title: string;
  body?: ReactNode;
  tone?: Tone;
  action?: ReactNode;
}) {
  return (
    <div className="card pad col" role={tone === "bad" ? "alert" : "status"} style={{ maxWidth: 560 }}>
      <div className="row">
        <Chip tone={tone}>{title}</Chip>
      </div>
      {body && <div className="sub s13">{body}</div>}
      {action && <div className="row wrap">{action}</div>}
    </div>
  );
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="col" aria-busy="true" aria-live="polite">
      {Array.from({ length: lines }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows never reorder
        <div key={i} className="bar" style={{ height: 12, width: `${90 - i * 15}%` }} />
      ))}
    </div>
  );
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Marks a trusted lane (such as the device stop control and app status announcements)
 * that must stay usable and audible while a modal dialog is open.
 *
 * Reserved for the shell's trusted kernel: the device stop lane (`shell/device-control`)
 * and the app status live region (`shell/system-states`). Screens, features, mini-apps and
 * extensions must not set it: a marked element escapes modal isolation, so it could sit
 * on top of a consent or approval dialog. A test in app-core fails if any other file uses it.
 */
const ISOLATE_KEEP = "data-isolate-keep";
const KEEP_SELECTOR = `[${ISOLATE_KEEP}]`;

/**
 * Make everything outside `keep` inert and hidden from assistive technology: each sibling
 * of `keep` and of its ancestors up to <body>. Elements marked `data-isolate-keep` stay
 * untouched; a sibling that contains one is entered and only its other parts are hidden.
 * Returns a function that restores the previous attributes. The dialog stays where it is
 * in the DOM, so scoped tokens (such as a route-scoped theme on the shell) still apply.
 */
function isolate(keep: HTMLElement): () => void {
  const touched: { el: Element; inert: string | null; hidden: string | null }[] = [];
  const hide = (el: Element) => {
    if (el.tagName === "SCRIPT" || el.matches(KEEP_SELECTOR)) return;
    if (el.querySelector(KEEP_SELECTOR)) {
      for (const child of Array.from(el.children)) hide(child);
      return;
    }
    touched.push({ el, inert: el.getAttribute("inert"), hidden: el.getAttribute("aria-hidden") });
    el.setAttribute("inert", "");
    el.setAttribute("aria-hidden", "true");
  };
  for (let node: HTMLElement | null = keep; node?.parentElement; node = node.parentElement) {
    for (const sibling of Array.from(node.parentElement.children)) if (sibling !== node) hide(sibling);
    if (node.parentElement === node.ownerDocument.body) break;
  }
  return () => {
    for (const { el, inert, hidden } of touched.reverse()) {
      if (inert === null) el.removeAttribute("inert");
      else el.setAttribute("inert", inert);
      if (hidden === null) el.removeAttribute("aria-hidden");
      else el.setAttribute("aria-hidden", hidden);
    }
  };
}

/**
 * Modal dialog: focus moves in on open and Tab / Shift+Tab wrap inside it; the rest of
 * the page is inert and hidden from assistive technology while it is open; Escape and a
 * backdrop click close it; focus returns to the element that opened it, or to what
 * `returnFocus` names once it closed. `full` fills the window, for narrow windows.
 */
export function Dialog({
  open,
  onClose,
  title,
  full,
  returnFocus,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  full?: boolean;
  returnFocus?: () => HTMLElement | null;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusRef = useRef(returnFocus);
  returnFocusRef.current = returnFocus;
  useEffect(() => {
    const dialog = ref.current;
    const overlay = overlayRef.current;
    if (!open || !dialog || !overlay) return;
    const doc = dialog.ownerDocument;
    const opener = doc.activeElement instanceof HTMLElement && !dialog.contains(doc.activeElement) ? doc.activeElement : null;
    const focusables = () => Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
    // Trusted lanes kept outside the dialog (the device stop control) stay in the Tab cycle.
    const kept = () =>
      Array.from(doc.querySelectorAll(KEEP_SELECTOR)).flatMap((k) => Array.from(k.querySelectorAll<HTMLElement>(FOCUSABLE)));
    const inScope = (n: Node) => dialog.contains(n) || (n instanceof Element && n.closest(KEEP_SELECTOR) !== null);
    const restoreBackground = isolate(overlay);
    (focusables()[0] ?? dialog).focus();
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e)) return;
      e.preventDefault();
      onCloseRef.current();
    };
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const list = [...focusables(), ...kept()];
      const first = list[0];
      const last = list[list.length - 1];
      const active = doc.activeElement;
      const index = active instanceof HTMLElement ? list.indexOf(active) : -1;
      if (!first || !last) {
        e.preventDefault();
        dialog.focus();
      } else if (index === -1) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey ? index === 0 : index === list.length - 1) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!dialog.contains(active) || !dialog.contains(list[index + (e.shiftKey ? -1 : 1)] ?? null)) {
        // Crossing between the dialog and a kept lane: the DOM order does not match the cycle.
        e.preventDefault();
        list[index + (e.shiftKey ? -1 : 1)]?.focus();
      }
    };
    // Focus that lands outside (a script, a browser without inert) is pulled back in.
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof Node && !inScope(e.target)) (focusables()[0] ?? dialog).focus();
    };
    // Tab is caught in the capture phase so a handler inside that stops propagation cannot
    // defeat the trap; Escape bubbles so inner controls (a combobox) can act on it first.
    const win = doc.defaultView ?? window;
    win.addEventListener("keydown", onTab, true);
    win.addEventListener("keydown", onEscape);
    doc.addEventListener("focusin", onFocusIn);
    return () => {
      win.removeEventListener("keydown", onTab, true);
      win.removeEventListener("keydown", onEscape);
      doc.removeEventListener("focusin", onFocusIn);
      restoreBackground();
      const back = returnFocusRef.current?.() ?? opener;
      if (back?.isConnected) back.focus();
    };
  }, [open]);
  if (!open) return null;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click is a pointer shortcut; Escape closes for keyboard users
    <div ref={overlayRef} className={full ? "overlay full" : "overlay"} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        className={full ? "card dialog full" : "card float dialog"}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>
  );
}

export function Widget({
  kind,
  title,
  meta,
  children,
  footer,
}: {
  kind?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="widget">
      <div className="whead">
        {kind}
        <b className="grow">{title}</b>
        {meta}
      </div>
      {children}
      {footer && <div className="wfoot">{footer}</div>}
    </div>
  );
}

export function ProgressBar({ value, color, label }: { value: number; color?: string; label: string }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className="bar" role="progressbar" aria-label={label} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${pct}%`, background: color }} />
    </div>
  );
}
