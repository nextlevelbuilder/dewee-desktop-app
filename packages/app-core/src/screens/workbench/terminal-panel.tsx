import { formatShortcut, Icon } from "@dewee/ui";
import { type RefObject, useId } from "react";
import { Link } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import type { DemoSamples } from "../../features/agents/samples";
import { LaneDemoBadge, OffButton } from "../../features/agents/ui";
import { WorkbenchOffNotice } from "../../features/agents/workbench-surface";
import { useT } from "../../runtime";
import { workbenchMessages } from "./messages";

const tab = { borderRadius: "9px 9px 0 0", padding: "7px 14px" } as const;

/**
 * DevBox sidebar, rendered read-only: no PTY is opened, and every control that
 * would act on the box is switched off (focusable, no handler) and described by
 * the off notice.
 */
export function TerminalPanel({ samples, logRef }: { samples?: DemoSamples; logRef: RefObject<HTMLDivElement | null> }) {
  const t = useT(workbenchMessages);
  const tl = useT(laneMessages);
  const box = samples?.demoDevbox;
  const offId = useId();
  const inputId = useId();
  return (
    <aside className="ak-wb-panel" aria-label={t("sidebar")}>
      <span className="drum-face strong" aria-hidden="true" style={{ width: 700, right: -300, bottom: -320, opacity: 0.6 }} />
      <div className="row wrap" style={{ padding: "10px 14px", borderBottom: "1px solid var(--rule)", position: "relative" }}>
        <span aria-hidden="true" style={{ width: 4, height: 28, borderRadius: 2, background: "var(--rule-strong)" }} />
        <h1 className="s13" style={{ margin: 0, fontWeight: 600 }}>
          {t("title")}
        </h1>
        {box ? (
          <>
            <LaneDemoBadge />
            <span className="tag tag-b">{t("devboxTag", { name: box.name, isolation: box.isolation, region: box.region })}</span>
            <span className="row small muted" style={{ gap: 6 }}>
              <span className="live" aria-hidden="true" />
              {t("attached")}
            </span>
          </>
        ) : (
          <span className="chip chip-n">{t("notConnected")}</span>
        )}
        <span className="row" style={{ marginLeft: "auto" }}>
          <OffButton className="btn btn-sm" describedBy={offId}>
            {t("detach")}
          </OffButton>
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
        {box?.sessions.map((s) => {
          const label = `${s.runtime} · ${s.mode === "CHAT" ? "Chat" : "TUI"}`;
          if (s.state === "attached")
            return (
              <span
                key={s.id}
                className="mono small"
                aria-current="page"
                style={{ ...tab, border: "1px solid var(--rule)", borderBottom: 0, background: "var(--term)" }}
              >
                {label}
              </span>
            );
          if (s.mode === "CHAT")
            return (
              <Link key={s.id} className="mono small btn-g" to="/workbench/chat">
                {label}
              </Link>
            );
          return (
            <OffButton key={s.id} className="mono small btn-g" describedBy={offId}>
              {s.runtime}
            </OffButton>
          );
        })}
        <OffButton className="btn-g" label={t("newSession")} describedBy={offId}>
          <Icon name="plus" size={14} />
        </OffButton>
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
        {samples?.demoTerminal.map((line) => (
          <div key={line.id} className={line.kind === "prompt" ? "muted" : `ak-${line.kind}`}>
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
            className="mono s13 grow ak-off"
            readOnly
            aria-disabled="true"
            aria-describedby={offId}
            placeholder={tl("terminalOff")}
            style={{ background: "transparent", border: 0, color: "var(--ink-3)" }}
          />
        </div>
      </div>
      <div className="row wrap small muted" style={{ padding: "10px 14px", borderTop: "1px solid var(--rule)", position: "relative" }}>
        {box && <span>{t("size", { cols: box.cols, rows: box.rows })}</span>}
        <span>{t("credentials")}</span>
        {box && (
          <details>
            <summary>{t("technical")}</summary>
            <span className="mono">{t("lease", { n: box.leaseGeneration })}</span>
          </details>
        )}
        <span className="row" style={{ marginLeft: "auto" }}>
          <OffButton className="btn btn-sm" describedBy={offId}>
            {t("interrupt", { key: formatShortcut("Ctrl+C") })}
          </OffButton>
          <OffButton className="btn-p btn-sm" describedBy={offId}>
            {t("share")}
          </OffButton>
        </span>
      </div>
    </aside>
  );
}
