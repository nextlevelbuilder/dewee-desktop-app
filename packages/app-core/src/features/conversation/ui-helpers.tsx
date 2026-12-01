import { Skeleton, StateNotice } from "@dewee/ui";
import { createContext, type ReactNode, useContext, useSyncExternalStore } from "react";
import type { NavigateFunction } from "react-router";
import { useT } from "../../runtime";
import { convMessages } from "./messages";
import type { SamplesStatus } from "./samples";
import "./conversation.css";

/**
 * A control that exists in the design but cannot act in this build. It stays visible and
 * keyboard-focusable (`aria-disabled`, not native `disabled`), does nothing when used,
 * and carries its reason both as a tooltip and as screen-reader text.
 */
export function OffButton({ className = "btn btn-sm", reason, children }: { className?: string; reason: string; children: ReactNode }) {
  return (
    <button type="button" className={`${className} cv-off`} aria-disabled="true" title={reason} onClick={(e) => e.preventDefault()}>
      {children}
      <span className="sr">. {reason}</span>
    </button>
  );
}

/** Leave the way the user arrived; a direct visit has no in-app history, so go to `fallback`. */
export function goBack(navigate: NavigateFunction, fallback: string): void {
  const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
  if (idx > 0) navigate(-1);
  else navigate(fallback);
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia?.(query);
      mq?.addEventListener("change", cb);
      return () => mq?.removeEventListener("change", cb);
    },
    () => window.matchMedia?.(query).matches ?? false,
    () => false,
  );
}

/** Narrow window / phone layout (design board 31). */
export const COMPACT_QUERY = "(max-width: 767px)";

export interface WidgetActions {
  /** Opens a mini-app in this room's panel (or sheet). Absent when there is no panel host. */
  openApp?(appId: string): void;
}

export const WidgetActionsContext = createContext<WidgetActions>({});
export const useWidgetActions = () => useContext(WidgetActionsContext);

/** Splits text into plain parts and @mentions of known agents or people. */
export function splitMentions(text: string, names: string[]): { text: string; mention: boolean }[] {
  const known = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!known.length) return [{ text, mention: false }];
  const escaped = known.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`@(?:${escaped.join("|")})`, "g");
  const out: { text: string; mention: boolean }[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) out.push({ text: text.slice(last, i), mention: false });
    out.push({ text: m[0], mention: true });
    last = i + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), mention: false });
  return out;
}

/** The agent addressed by an @mention, if any; otherwise undefined. */
export function mentionedAgent<T extends { id: string; name: string }>(text: string, agents: T[]): T | undefined {
  const lower = text.toLowerCase();
  return [...agents].sort((a, b) => b.name.length - a.name.length).find((a) => lower.includes(`@${a.name.toLowerCase()}`));
}

/** Shown while demo sample data loads, or when it failed to load. Callers provide the landmark. */
export function SamplesNotice({ status }: { status: Exclude<SamplesStatus, "ready" | "off"> }) {
  const t = useT(convMessages);
  return (
    <div className="cv-main" style={{ padding: 28 }} aria-busy={status === "pending"}>
      {status === "pending" ? (
        <>
          <span className="sr" role="status">
            {t("samplesLoading")}
          </span>
          <Skeleton lines={4} />
        </>
      ) : (
        <StateNotice
          title={t("samplesFailed")}
          body={t("samplesFailedBody")}
          action={
            <button type="button" className="btn" onClick={() => window.location.reload()}>
              {t("reload")}
            </button>
          }
        />
      )}
    </div>
  );
}
