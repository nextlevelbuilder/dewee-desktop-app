import { Button, StateNotice } from "@dewee/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../../../runtime";
import { type AppBridge, createAppBridge, type HostContext, type Violation } from "./bridge";
import { panelHostMessages } from "./messages";

/**
 * The only sandbox this host grants: scripts run, but the frame has an opaque origin
 * (no `allow-same-origin`), so it cannot read the host page, its storage or cookies,
 * and cannot reach any native bridge the host page has. No forms, popups, downloads,
 * modals or top-level navigation.
 */
export const FRAME_SANDBOX = "allow-scripts";

/**
 * The content policy the host imposes on every view, whatever the document says: inline
 * script and style only, and no network, images, fonts, media, nested frames, workers,
 * form targets or base URL. A view's own policy can only narrow this (policies
 * intersect). It does not stop a view navigating its own frame; that needs the separate
 * content origin docs/MCP.md describes, and real `ui://` views stay off until it exists.
 */
export const HOST_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";

/** The view document with the host policy as the first element, ahead of anything the view wrote. */
export function withHostPolicy(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${HOST_CSP}">${html.replace(/^\s*<!doctype html>/i, "")}`;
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
 * One mini-app view in a sandboxed frame, with its own bridge session. The session
 * ends, and its listener and timers go, when the frame unmounts, when the frame loads
 * a second document (the view navigated itself away), or when the view never finishes
 * the handshake. A new session starts only from a fresh mount (Reopen).
 */
export function AppFrame({
  name,
  document: html,
  toolResult,
  onViolation,
  onReopen,
}: {
  name: string;
  /** The view document, rendered as `srcdoc` inside the sandbox. */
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
  const latest = useRef({ toolResult, locale, onViolation });
  latest.current = { toolResult, locale, onViolation };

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
  }, [session]);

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
      key={session}
      ref={ref}
      title={t("frameTitle", { name })}
      sandbox={FRAME_SANDBOX}
      srcDoc={withHostPolicy(html)}
      referrerPolicy="no-referrer"
      className="app-frame"
      style={{ width: "100%", border: 0, flex: height ? "none" : 1, height: height ?? undefined, minHeight: 120 }}
      onLoad={() => {
        loads.current += 1;
        // A second document is not the view this session was opened for.
        if (loads.current > 1) {
          // Nothing is sent to the document that replaced the view.
          bridge.current?.dispose("navigated", false);
          setStopped("navigated");
        }
      }}
    />
  );
}
