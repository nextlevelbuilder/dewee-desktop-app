import { Button, Chip, Skeleton, StateNotice } from "@dewee/ui";
import { useId, useState } from "react";
import { Link } from "react-router";
import { workMessages } from "../../features/work/messages";
import { GuardedButton, TechDetails, WorkDemoBadge } from "../../features/work/parts";
import { useSampleState } from "../../features/work/samples";
import { useAvailability, useLocale, useT } from "../../runtime";
import type { DiffFile } from "./demo";
import { reviewMessages } from "./messages";

/**
 * Review & accept. Code review belongs to the DevBox (workbench) feature, which is
 * dark in this build: the result renders read-only, and Accept / Request changes
 * stay disabled with the reason. No client method serves review data yet, so only
 * a demo runtime shows the sample.
 */
type Review = typeof import("./demo").DEMO_REVIEW;

const loadSamples = () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null);

export default function DiffReviewScreen() {
  const t = useT(reviewMessages);
  const dark = useAvailability("workbench-session") === "dark";
  const samples = useSampleState("diff-review", loadSamples);
  const r = samples.data?.DEMO_REVIEW;

  const offNotice = dark && <StateNotice tone="warn" title={t("offTitle")} body={t("offBody")} />;
  if (samples.loading) {
    return (
      <main className="main" style={{ padding: 28 }}>
        <Skeleton lines={5} />
      </main>
    );
  }
  if (!r) {
    return (
      <main className="main col" style={{ padding: 28, gap: 16 }}>
        {offNotice}
        <StateNotice
          title={t("emptyTitle")}
          body={t("emptyBody")}
          action={
            <Link className="btn" to="/tasks">
              {t("emptyAction")}
            </Link>
          }
        />
      </main>
    );
  }

  return (
    <main className="main" style={{ display: "flex", flexWrap: "wrap", alignItems: "stretch" }} aria-labelledby="review-title">
      <section style={{ flex: "999 1 560px", minWidth: 0, display: "flex", flexDirection: "column" }}>
        <div
          className="row wrap"
          style={{ padding: "16px clamp(16px, 3vw, 28px)", borderBottom: "1px solid var(--rule)", background: "var(--surface)" }}
        >
          <Link to="/workbench/chat" className="small">
            {t("back")}
          </Link>
          <div className="grow" style={{ minWidth: 200 }}>
            <div className="row">
              <span className="mono small muted">{`${r.ref} · ${r.agent} · ${t("devbox", { name: r.devbox })}`}</span>
              <WorkDemoBadge />
            </div>
            <h1 id="review-title" className="h2" style={{ margin: 0 }}>
              {r.title}
            </h1>
          </div>
          <Chip tone="neutral">{t("ready")}</Chip>
        </div>
        <div className="col" style={{ padding: "22px clamp(16px, 3vw, 28px)", gap: 16 }}>
          {offNotice}
          <h2 className="sr">{t("diffs")}</h2>
          {r.files.map((f) => (
            <FileDiff key={f.path} file={f} />
          ))}
          <section className="card pad col" aria-labelledby="evidence-title">
            <h2 id="evidence-title" style={{ font: "inherit", fontWeight: 600, margin: 0 }}>
              {t("evidence")}
            </h2>
            {r.evidence.map((e) => (
              <div key={e.text} className="row s13">
                <Chip tone={e.ok ? "ok" : "neutral"}>{e.ok ? t("pass") : t("notRun")}</Chip>
                {e.text}
              </div>
            ))}
          </section>
        </div>
      </section>
      <DecisionPanel review={r} reason={dark ? t("decideOff") : t("decideNoMethod")} />
    </main>
  );
}

function FileDiff({ file }: { file: DiffFile }) {
  const t = useT(reviewMessages);
  const [open, setOpen] = useState(!file.collapsed);
  const bodyId = useId();
  return (
    <section className="card" style={{ overflow: "hidden" }} aria-label={file.path}>
      <div className="row" style={{ padding: "10px 14px", background: "var(--paper-3)" }}>
        <span className="mono s13 grow" style={{ overflowWrap: "anywhere" }}>
          {file.path}
        </span>
        <span className="small" style={{ color: "var(--success-ink)" }}>
          +{file.added}
          <span className="sr"> {t("added")}</span>
        </span>
        {file.removed > 0 && (
          <span className="small" style={{ color: "var(--danger)" }}>
            −{file.removed}
            <span className="sr"> {t("removed")}</span>
          </span>
        )}
      </div>
      {open ? (
        <div id={bodyId} className="mono s13" style={{ lineHeight: 1.8, overflowX: "auto" }}>
          {file.lines.map((l) => (
            <div
              key={`${l.kind}-${l.no}-${l.text}`}
              style={{
                padding: "0 14px",
                whiteSpace: "pre",
                background: l.kind === "add" ? "var(--success-soft)" : l.kind === "del" ? "var(--danger-soft)" : undefined,
                color: l.kind === "add" ? "var(--success-ink)" : l.kind === "del" ? "var(--danger)" : "var(--ink-3)",
              }}
            >
              {l.kind === "add" && <span className="sr">{t("added")}: </span>}
              {l.kind === "del" && <span className="sr">{t("removed")}: </span>}
              {`${l.no} ${l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "} ${l.text}`}
            </div>
          ))}
          {file.collapsed && (
            <div className="pad">
              <Button small variant="ghost" onClick={() => setOpen(false)} aria-controls={bodyId}>
                {t("collapse")}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="pad small muted row">
          {t("addedLines", { n: file.added })} ·
          <Button small variant="ghost" onClick={() => setOpen(true)} aria-expanded={false}>
            {t("expand", { file: file.path })}
          </Button>
        </div>
      )}
    </section>
  );
}

/** Deciding has no client method yet and is dark here, so both actions stay disabled with the reason shown. */
function DecisionPanel({ review: r, reason }: { review: Review; reason: string }) {
  const t = useT(reviewMessages);
  const tw = useT(workMessages);
  const locale = useLocale();
  const noteId = useId();
  const reasonId = useId();
  return (
    <aside
      className="panel"
      aria-labelledby="decision-title"
      style={{ flex: "1 1 320px", maxWidth: 380, padding: 24, display: "flex", flexDirection: "column", gap: 14 }}
    >
      <h2 id="decision-title" className="eyebrow" style={{ margin: 0 }}>
        {t("decision")}
      </h2>
      <div className="card pad col">
        <label className="field" htmlFor={noteId}>
          {t("note")}
          <textarea
            id={noteId}
            className="input"
            rows={3}
            placeholder={t("notePlaceholder")}
            readOnly
            aria-describedby={reasonId}
            style={{ cursor: "not-allowed" }}
          />
        </label>
        <div className="row wrap">
          <GuardedButton blocked describedBy={reasonId}>
            {t("requestChanges")}
          </GuardedButton>
          <GuardedButton variant="success" blocked describedBy={reasonId}>
            {t("accept")}
          </GuardedButton>
        </div>
        <div id={reasonId} className="small" style={{ color: "var(--warning-ink)" }}>
          {reason}
        </div>
        <div className="small muted">{t("acceptNote", { ref: r.ref, room: r.room })}</div>
      </div>
      <div className="card pad row drum-corner">
        <span className="seal" aria-hidden="true" style={{ display: "grid", placeItems: "center", flex: "none" }}>
          10
        </span>
        <div className="small sub">{t("sealNote")}</div>
      </div>
      <div className="small muted">{r.requestedBy[locale]}</div>
      <TechDetails rows={[{ label: tw("idTrace"), value: r.trace }]} />
    </aside>
  );
}
