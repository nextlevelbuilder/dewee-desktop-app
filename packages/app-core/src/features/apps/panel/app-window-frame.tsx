import { Button, StateNotice } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../../../runtime";
import { withHostPolicy } from "./app-frame";
import { type AppBridge, createAppBridge, type HostContext, type Violation } from "./bridge";
import { panelHostMessages } from "./messages";
import { type AppViewNotice, type AppViewWindowHost, viewWindowTransport } from "./view-window";

/** How long the window may take to open and pass its isolation check. */
const OPEN_TIMEOUT_MS = 20_000;

type State =
  | { kind: "opening" }
  | { kind: "open"; generation: number }
  | { kind: "closed" }
  // The isolation check refused the window.
  | { kind: "refused" }
  // The host could not open the window at all (it did not build, the previous one did not
  // close, the network guard did not start): nothing was checked, so nothing is claimed.
  | { kind: "failed" }
  | { kind: "stopped"; why: "navigated" | "timeout" };

function currentTheme(): HostContext["theme"] {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

/**
 * One mini-app view in the desktop's separate view window (`AppViewWindowHost`, #158),
 * with the same bridge session and method allowlist as an in-page frame. The panel shows
 * where the view is and keeps the controls: show the window, close it, reopen it. The
 * window closes when the panel unmounts (switching apps or rooms, signing out, leaving
 * the workspace). Nothing falls back to rendering the view in this window: if the host
 * refuses the window because it failed its isolation check, or cannot open it at all, the
 * panel says which.
 */
export function AppWindowFrame({
  name,
  host,
  document: html,
  toolResult,
  onViolation,
  onReopen,
}: {
  name: string;
  host: AppViewWindowHost;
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
  const [state, setState] = useState<State>({ kind: "opening" });
  const [attempt, setAttempt] = useState(0);
  // Latest values for callbacks that outlive a render.
  const latest = useRef({ toolResult, locale, onViolation, html, title: t("frameTitle", { name }) });
  latest.current = { toolResult, locale, onViolation, html, title: t("frameTitle", { name }) };

  useEffect(() => {
    // `attempt` restarts the window after Reopen; read it so the dependency is real.
    void attempt;
    let ended = false;
    let generation: number | null = null;
    let bridge: AppBridge | null = null;
    let unlisten: (() => void) | null = null;
    const handlers = new Set<(notice: AppViewNotice) => void>();
    const subscribe = (handler: (notice: AppViewNotice) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    };
    const finish = (next: State, close: boolean) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      bridge?.dispose("closed", false);
      if (close && generation !== null) host.close(generation).catch(() => {});
      setState(next);
    };
    const timer = setTimeout(() => {
      if (!bridge) finish({ kind: "stopped", why: "timeout" }, true);
    }, OPEN_TIMEOUT_MS);

    // Notices that arrive before `open` answers with this mount's generation wait here.
    const early: AppViewNotice[] = [];
    const onNotice = (notice: AppViewNotice) => {
      if (generation === null) {
        if (early.length < 64) early.push(notice);
        return;
      }
      for (const handler of handlers) handler(notice);
      if (ended || notice.generation !== generation) return;
      switch (notice.kind) {
        case "ready": {
          if (bridge) return;
          clearTimeout(timer);
          const mount = notice.generation;
          bridge = createAppBridge({
            transport: viewWindowTransport(host, mount, subscribe),
            view: { html: withHostPolicy(latest.current.html), title: latest.current.title },
            hostContext: () => ({
              theme: currentTheme(),
              locale: latest.current.locale,
              displayMode: "inline",
              availableDisplayModes: ["inline"],
            }),
            onInitialized: () => bridge?.notify("ui/notifications/tool-result", latest.current.toolResult),
            onTimeout: () => finish({ kind: "stopped", why: "timeout" }, true),
            onNavigated: () => finish({ kind: "stopped", why: "navigated" }, true),
            onViolation: (kind, method) => latest.current.onViolation?.(kind, method),
          });
          setState({ kind: "open", generation: mount });
          return;
        }
        case "navigated":
          return finish({ kind: "stopped", why: "navigated" }, true);
        case "closed":
          return finish({ kind: "closed" }, false);
        case "refused":
          return finish({ kind: "refused" }, false);
        default:
          return;
      }
    };

    (async () => {
      try {
        const stop = await host.listen(onNotice);
        if (ended) return stop();
        unlisten = stop;
        generation = await host.open(latest.current.title);
        if (ended) {
          host.close(generation).catch(() => {});
          return;
        }
        for (const notice of early.splice(0)) onNotice(notice);
      } catch {
        finish({ kind: "failed" }, true);
      }
    })();

    return () => {
      if (!ended) {
        ended = true;
        clearTimeout(timer);
        // Tell an initialized view why, then close its window.
        bridge?.dispose("closed");
        if (generation !== null) host.close(generation).catch(() => {});
      }
      unlisten?.();
    };
  }, [attempt, host]);

  const reopen = (
    <Button
      onClick={() => {
        setState({ kind: "opening" });
        setAttempt((n) => n + 1);
        onReopen?.();
      }}
    >
      {t("reopen")}
    </Button>
  );

  switch (state.kind) {
    case "opening":
      return (
        <div style={{ padding: 12 }}>
          <StateNotice title={t("windowOpening", { name })} body={t("windowBody")} />
        </div>
      );
    case "open":
      return (
        <div style={{ padding: 12 }}>
          <StateNotice
            title={t("windowOpenTitle", { name })}
            body={t("windowBody")}
            action={
              <div className="row" style={{ gap: 8 }}>
                <Button onClick={() => host.focus(state.generation).catch(() => {})}>{t("windowShow")}</Button>
                <Button onClick={() => host.close(state.generation).catch(() => {})}>{t("windowClose")}</Button>
              </div>
            }
          />
        </div>
      );
    case "closed":
      return (
        <div style={{ padding: 12 }}>
          <StateNotice title={t("windowClosedTitle", { name })} body={t("windowClosedBody")} action={reopen} />
        </div>
      );
    case "refused":
      return (
        <div style={{ padding: 12 }}>
          <StateNotice tone="bad" title={t("windowUnsafeTitle", { name })} body={t("windowUnsafeBody")} action={reopen} />
        </div>
      );
    case "failed":
      return (
        <div style={{ padding: 12 }}>
          <StateNotice tone="bad" title={t("windowFailedTitle", { name })} body={t("windowFailedBody")} action={reopen} />
        </div>
      );
    case "stopped":
      return (
        <div style={{ padding: 12 }}>
          <StateNotice
            tone="bad"
            title={t("stoppedTitle", { name })}
            body={t(state.why === "navigated" ? "stoppedNavigated" : "stoppedTimeout")}
            action={reopen}
          />
        </div>
      );
  }
}
