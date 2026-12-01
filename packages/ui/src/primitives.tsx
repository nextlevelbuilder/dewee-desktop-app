import type { ButtonHTMLAttributes, ReactNode } from "react";
import { createContext, useContext, useEffect, useId, useRef } from "react";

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
  const initial = name.trim().charAt(0).toUpperCase() || "?";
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
 * Modal dialog: focus moves inside on open, Tab and Shift+Tab stay inside, Escape closes,
 * and focus returns to the element that opened it. `onClose` may be an inline function;
 * the open/close effect only re-runs when `open` changes.
 */
export function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const focusables = () => Array.from(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    (focusables()[0] ?? ref.current)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab" || !ref.current) return;
      const list = focusables();
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      if (!first || !last) {
        e.preventDefault();
        ref.current.focus();
      } else if (e.shiftKey && (active === first || !ref.current.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !ref.current.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (prev?.isConnected) prev.focus();
    };
  }, [open]);
  if (!open) return null;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click is a pointer shortcut; Escape closes for keyboard users
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className="card float dialog" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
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
