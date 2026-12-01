import { Icon } from "@dewee/ui";
import { type RefObject, useId } from "react";
import { Link } from "react-router";
import { demoDevbox, demoTerminal } from "../../features/agents/demo-samples";
import { laneMessages } from "../../features/agents/messages";
import { LaneDemoBadge, shortcut } from "../../features/agents/ui";
import { WorkbenchOffNotice } from "../../features/agents/workbench-surface";
import { useRuntime, useT } from "../../runtime";
import { workbenchMessages } from "./messages";

const tab = { borderRadius: "9px 9px 0 0", padding: "7px 14px" } as const;

/**
 * DevBox sidebar, rendered read-only: no PTY is opened and every control that
 * would act on the box is disabled and described by the off notice.
 */
export function TerminalPanel({ logRef }: { logRef: RefObject<HTMLDivElement | null> }) {
  const t = useT(workbenchMessages);
  const tl = useT(laneMessages);
  const { demo } = useRuntime();
  const offId = useId();
  const inputId = useId();
  return (
    <aside
      aria-label={t("sidebar")}
      style={{
        flex: "999 1 620px",
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        background: "var(--paper-2)",
        position: "relative",
        overflow: "hidden",
      }}
    >
      <span className="drum-face strong" aria-hidden="true" style={{ width: 700, right: -300, bottom: -320, opacity: 0.6 }} />
      <div className="row wrap" style={{ padding: "10px 14px", borderBottom: "1px solid var(--rule)", position: "relative" }}>
        <span aria-hidden="true" style={{ width: 4, height: 28, borderRadius: 2, background: "var(--rule-strong)" }} />
        <h1 className="s13" style={{ margin: 0, fontWeight: 600 }}>
          {t("title")}
        </h1>
        {demo ? (
          <>
            <LaneDemoBadge />
            <span className="tag tag-b">
              {t("devboxTag", { name: demoDevbox.name, isolation: demoDevbox.isolation, region: demoDevbox.region })}
            </span>
            <span className="row small muted" style={{ gap: 6 }}>
              <span className="live" aria-hidden="true" />
              {t("attached", { n: demoDevbox.leaseGeneration })}
            </span>
          </>
        ) : (
          <span className="chip chip-n">{t("notConnected")}</span>
        )}
        <span className="row" style={{ marginLeft: "auto" }}>
          <button type="button" className="btn btn-sm" disabled aria-describedby={offId}>
            {t("detach")}
          </button>
          <Link className="btn-g" to="/chat" aria-label={t("close")}>
            <Icon name="close" size={16} />
          </Link>
        </span>
      </div>
      <WorkbenchOffNotice id={offId} />
      <nav
        aria-label={t("sessions")}
        className="row"
        style={{ gap: 4, padding: "8px 14px 0", borderBottom: "1px solid var(--rule)", position: "relative" }}
      >
        <span
          className="mono small"
          aria-current="page"
          style={{ ...tab, border: "1px solid var(--rule)", borderBottom: 0, background: "var(--term)" }}
        >
          {demo ? "claude · TUI" : "TUI"}
        </span>
        {demo && (
          <>
            <Link className="mono small btn-g" to="/workbench/chat">
              codex · Chat
            </Link>
            <button type="button" className="mono small btn-g" disabled aria-describedby={offId}>
              bash
            </button>
          </>
        )}
        <button type="button" className="btn-g" aria-label={t("newSession")} disabled aria-describedby={offId}>
          <Icon name="plus" size={14} />
        </button>
      </nav>
      <div
        ref={logRef}
        role="log"
        aria-label={t("terminal")}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable output must be reachable by keyboard to read it
        tabIndex={0}
        className="mono s13 ak-term"
        style={{ flex: 1, padding: "16px 18px", position: "relative", overflow: "auto" }}
      >
        {demo &&
          demoTerminal.map((line) => (
            <div key={line.text} className={line.kind === "prompt" ? "muted" : `ak-${line.kind}`}>
              {line.text}
            </div>
          ))}
        <div className="row" style={{ gap: 6, marginTop: 8 }}>
          <label htmlFor={inputId} className="sr">
            {t("terminalInput")}
          </label>
          <span aria-hidden="true">›</span>
          <input
            id={inputId}
            className="mono s13 grow"
            disabled
            aria-describedby={offId}
            placeholder={tl("terminalOff")}
            style={{ background: "transparent", border: 0, color: "var(--ink-3)" }}
          />
        </div>
      </div>
      <div className="row wrap small muted" style={{ padding: "10px 14px", borderTop: "1px solid var(--rule)", position: "relative" }}>
        {demo && <span>{t("size", { cols: demoDevbox.cols, rows: demoDevbox.rows })}</span>}
        <span>{t("credentials")}</span>
        <span className="row" style={{ marginLeft: "auto" }}>
          <button type="button" className="btn btn-sm" disabled aria-describedby={offId}>
            {t("interrupt", { key: shortcut("⌃C", "Ctrl+C") })}
          </button>
          <button type="button" className="btn-p btn-sm" disabled aria-describedby={offId}>
            {t("share")}
          </button>
        </span>
      </div>
    </aside>
  );
}
