import { APP_VIEW_CSP } from "@dewee/core";
import { Button, StateNotice } from "@dewee/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../../../runtime";
import { type AppBridge, createAppBridge, type HostContext, type Violation } from "./bridge";
import { panelHostMessages } from "./messages";

/**
 * The sandbox of the frame that holds the proxy. The proxy needs its own origin, the
 * separate sandbox origin that serves nothing but the proxy, so the host can check where
 * its messages come from; it gets no forms, popups, downloads, modals or top-level
 * navigation. The view itself runs one level deeper, in the proxy's scripts-only frame,
 * with an opaque origin.
 */
export const PROXY_FRAME_SANDBOX = "allow-scripts allow-same-origin";

/**
 * The view document with the view policy as its first element, ahead of anything the view
 * wrote. The proxy's response header already imposes this policy on the view's frame;
 * this copy keeps it in force should a host ever serve the proxy without it. A view's own
 * policy can only narrow it.
 */
export function withHostPolicy(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${APP_VIEW_CSP}">${html.replace(/^\s*<!doctype html>/i, "")}`;
}

/** Distinct refusal kinds kept per session; the rest are counted together. */
const MAX_REFUSAL_KEYS = 16;

/**
 * Counts refused messages for one session by kind and method name (never payload), and
 * reports the tally once, when the session ends, in development builds only. No product
 * diagnostics channel exists yet; this keeps the evidence bounded until one does.
 */
function refusalTally() {
  const counts = new Map<string, number>();
  return {
    add(kind: Violation, method?: string) {
      let key = method ? `${kind}:${method.slice(0, 64)}` : kind;
      if (!counts.has(key) && counts.size >= MAX_REFUSAL_KEYS) key = "other";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    },
    report() {
      if (!import.meta.env.DEV || counts.size === 0) return;
      console.debug("[mini-app] refused view messages", Object.fromEntries(counts));
    },
  };
}

function currentTheme(): HostContext["theme"] {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

type Stopped = "navigated" | "timeout";

/**
 * One mini-app view, rendered through the sandbox proxy at `origin`, with its own bridge
 * session. The session ends, and its listener and timers go, when the frame unmounts,
 * when the frame or the view frame inside it loads a second document (the proxy or the
 * view navigated away), or when the view never finishes the handshake. A new session
 * starts only from a fresh mount (Reopen).
 */
export function AppFrame({
  name,
  origin,
  document: html,
  toolResult,
  onViolation,
  onReopen,
}: {
  name: string;
  /** The sandbox origin that serves the proxy, from the runtime; compared as an exact string. */
  origin: string;
  /** The view document, which the proxy renders as `srcdoc` inside its own sandbox. */
  document: string;
  /** Sent once, after the view reports it is initialized. */
  toolResult: Record<string, unknown>;
  onViolation?(kind: Violation, method?: string): void;
  /** Reopen was pressed; the caller moves focus to a stable control, since the button goes away. */
  onReopen?(): void;
}) {
  const t = useT(panelHostMessages);
  const locale = useLocale();
  const ref = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<AppBridge | null>(null);
  const loads = useRef(0);
  const [height, setHeight] = useState<number | null>(null);
  const [stopped, setStopped] = useState<Stopped | null>(null);
  const [session, setSession] = useState(0);
  // Latest values for callbacks that outlive a render.
  const latest = useRef({ toolResult, locale, onViolation, html, title: t("frameTitle", { name }) });
  latest.current = { toolResult, locale, onViolation, html, title: t("frameTitle", { name }) };

  // A layout effect, so on close the session ends while the frame is still attached
  // and the view can still be told why.
  useLayoutEffect(() => {
    // `session` restarts the bridge after Reopen; read it so the dependency is real.
    void session;
    loads.current = 0;
    const refused = refusalTally();
    const b = createAppBridge({
      host: window,
      frame: () => ref.current?.contentWindow ?? null,
      origin,
      view: { html: withHostPolicy(latest.current.html), title: latest.current.title },
      hostContext: () => ({
        theme: currentTheme(),
        locale: latest.current.locale,
        displayMode: "inline",
        availableDisplayModes: ["inline"],
      }),
      onInitialized: () => b.notify("ui/notifications/tool-result", latest.current.toolResult),
      onSizeChanged: setHeight,
      onTimeout: () => {
        b.dispose("timeout");
        setStopped("timeout");
      },
      // Nothing is sent to the document that replaced the proxy or the view.
      onNavigated: () => setStopped("navigated"),
      onViolation: (kind, method) => {
        refused.add(kind, method);
        latest.current.onViolation?.(kind, method);
      },
    });
    bridge.current = b;
    return () => {
      b.dispose("closed");
      refused.report();
      bridge.current = null;
    };
  }, [session, origin]);

  if (stopped) {
    return (
      <div style={{ padding: 12 }}>
        <StateNotice
          tone="bad"
          title={t("stoppedTitle", { name })}
          body={t(stopped === "navigated" ? "stoppedNavigated" : "stoppedTimeout")}
          action={
            <Button
              onClick={() => {
                setStopped(null);
                setHeight(null);
                setSession((n) => n + 1);
                onReopen?.();
              }}
            >
              {t("reopen")}
            </Button>
          }
        />
      </div>
    );
  }
  return (
    <iframe
      key={`${session}:${origin}`}
      ref={ref}
      title={t("frameTitle", { name })}
      sandbox={PROXY_FRAME_SANDBOX}
      src={`${origin}/`}
      referrerPolicy="no-referrer"
      className="app-frame"
      style={{ width: "100%", border: 0, flex: height ? "none" : 1, height: height ?? undefined, minHeight: 120 }}
      onLoad={() => {
        loads.current += 1;
        // A second document in the frame is not the proxy this session was opened with.
        if (loads.current > 1) {
          bridge.current?.dispose("navigated", false);
          setStopped("navigated");
        }
      }}
    />
  );
}
