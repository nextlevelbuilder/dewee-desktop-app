import { Button, Chip, Skeleton, StateNotice } from "@dewee/ui";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { CopyId, DisabledAction, WorkDemoBadge } from "../../features/work/parts";
import { useSampleState } from "../../features/work/samples";
import { useLocale, useRuntime, useT } from "../../runtime";
import { AUDIT_RESULTS, type AuditRow, countByResult, filterAudit, formatAuditTime, parseResultFilter, type ResultFilter } from "./filter";
import { auditMessages } from "./messages";
import { SettingsNav } from "./settings-nav";

const RESULT_TONE = { allowed: "ok", blocked: "bad", cancelled: "neutral", unknown: "warn" } as const;
const FILTERS: ResultFilter[] = ["all", ...AUDIT_RESULTS];
const loadSamples = () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null);

/**
 * Audit log: every attempt with its result and trace. No client method reads the
 * audit log yet, so only a demo runtime shows (sample) records; export is gated.
 */
export default function AuditScreen() {
  const t = useT(auditMessages);
  const { demo } = useRuntime();
  const locale = useLocale();
  const sampleState = useSampleState("audit", loadSamples);
  const samples = sampleState.data;
  const [params, setParams] = useSearchParams();
  const result = parseResultFilter(params.get("result"));
  const query = params.get("q") ?? "";
  const rows = useMemo(() => samples?.demoAuditRows() ?? [], [samples]);
  const visible = useMemo(() => filterAudit(rows, result, query), [rows, result, query]);
  const counts = useMemo(() => countByResult(rows), [rows]);

  const set = (key: string, value: string) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (value === "" || value === "all") next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: key === "q" },
    );

  return (
    <main className="main" style={{ display: "flex", flexWrap: "wrap", alignItems: "stretch" }}>
      <SettingsNav />
      <section
        aria-labelledby="audit-title"
        style={{
          flex: "999 1 600px",
          minWidth: 0,
          padding: "26px clamp(16px, 3vw, 32px)",
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
          <div className="grow">
            <div className="row">
              <div className="eyebrow">{t("eyebrow")}</div>
              {demo && <WorkDemoBadge />}
            </div>
            <h1 id="audit-title" className="h1" style={{ marginTop: 6 }}>
              {t("title")} <span className="em">{t("titleEm")}</span>
            </h1>
          </div>
          <DisabledAction label={t("exportCsv")} reason={t("exportOff")} />
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        {sampleState.loading ? (
          <Skeleton lines={5} />
        ) : !samples ? (
          <StateNotice
            title={t("offTitle")}
            body={t("offBody")}
            action={
              <Link className="btn" to="/settings">
                {t("offAction")}
              </Link>
            }
          />
        ) : (
          <>
            <div className="row wrap">
              <fieldset className="row wrap" style={{ border: 0, padding: 0, margin: 0, gap: 6 }}>
                <legend className="sr">{t("resultFilter")}</legend>
                {FILTERS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={f === result ? "chip" : "chip chip-n"}
                    aria-pressed={f === result}
                    onClick={() => set("result", f)}
                    style={{ cursor: "pointer", border: 0 }}
                  >
                    {t(`filter.${f}`)} {counts[f]}
                  </button>
                ))}
              </fieldset>
              <input
                type="search"
                aria-label={t("search")}
                className="input"
                placeholder={t("searchPlaceholder")}
                value={query}
                onChange={(e) => set("q", e.target.value)}
                style={{ maxWidth: 280, marginLeft: "auto" }}
              />
            </div>
            {visible.length === 0 ? (
              <StateNotice
                title={t("noMatch")}
                body={t("noMatchBody")}
                action={<Button onClick={() => setParams(new URLSearchParams(), { replace: true })}>{t("clear")}</Button>}
              />
            ) : (
              <AuditTable rows={visible} />
            )}
            <div className="small muted">
              {t("privacy")} {samples.DEMO_RETENTION[locale]}
            </div>
          </>
        )}
      </section>
    </main>
  );
}

function AuditTable({ rows }: { rows: AuditRow[] }) {
  const t = useT(auditMessages);
  const locale = useLocale();
  return (
    <div className="card" style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 760 }}>
        <thead>
          <tr>
            <th scope="col">{t("thTime")}</th>
            <th scope="col">{t("thWho")}</th>
            <th scope="col">{t("thAction")}</th>
            <th scope="col">{t("thResult")}</th>
            <th scope="col">{t("thTrace")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="mono">{formatAuditTime(r.at, locale)}</td>
              <td>{r.onBehalfOf ? t("actorFor", { actor: r.actor, who: r.onBehalfOf === "you" ? t("you") : r.onBehalfOf }) : r.actor}</td>
              <td>
                <span className="mono">{r.action}</span> → {r.target}
              </td>
              <td>
                <Chip tone={RESULT_TONE[r.result]}>
                  {[t(`result.${r.result}`), r.detail ? t(`detail.${r.detail}`) : null].filter(Boolean).join(" · ")}
                </Chip>
              </td>
              <td>
                <CopyId value={r.trace} label={t("thTrace")} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
