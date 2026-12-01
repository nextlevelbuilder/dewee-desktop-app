import { Button, StateNotice } from "@dewee/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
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
}: {
  name: string;
  /** The view document, rendered as `srcdoc` inside the sandbox. */
  document: string;
  /** Sent once, after the view reports it is initialized. */
  toolResult: Record<string, unknown>;
  onViolation?(kind: Violation): void;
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
      onViolation: (kind) => latest.current.onViolation?.(kind),
    });
    bridge.current = b;
    return () => {
      b.dispose("closed");
      bridge.current = null;
    };
  }, [session]);

  // The view keeps the host's theme and language while it is open.
  useEffect(() => {
    bridge.current?.notify("ui/notifications/host-context-changed", { theme: currentTheme(), locale });
  }, [locale]);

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
      srcDoc={html}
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
