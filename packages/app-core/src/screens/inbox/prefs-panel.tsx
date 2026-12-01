import { mascotUrl } from "@dewee/ui";
import { useId, useState } from "react";
import { useLocale, useRuntime, useT } from "../../runtime";
import { inboxMessages } from "./messages";

const PREFS = [
  { key: "prefDm", on: true },
  { key: "prefApprovals", on: true },
  { key: "prefResults", on: true },
  { key: "prefProgress", on: false },
  { key: "prefApps", on: false },
] as const;

type PrefKey = (typeof PREFS)[number]["key"];

/**
 * Notification preferences. No client method syncs them yet: a demo runtime lets
 * the toggles move locally (labelled, not saved); otherwise they show the
 * defaults read-only with the reason.
 */
export function PrefsPanel({ quiet }: { quiet?: { en: string; vi: string } }) {
  const t = useT(inboxMessages);
  const { demo } = useRuntime();
  const locale = useLocale();
  const noteId = useId();
  const [prefs, setPrefs] = useState<Record<PrefKey, boolean>>(
    () => Object.fromEntries(PREFS.map((p) => [p.key, p.on])) as Record<PrefKey, boolean>,
  );
  return (
    <aside
      className="panel"
      aria-label={t("prefsTitle")}
      style={{ flex: "1 1 300px", maxWidth: 340, padding: "28px 22px", display: "flex", flexDirection: "column", gap: 14 }}
    >
      <h2 className="eyebrow" style={{ margin: 0 }}>
        {t("prefsTitle")}
      </h2>
      <fieldset className="col s13" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="sr">{t("prefsTitle")}</legend>
        {PREFS.map((p) => (
          // Read-only outside demo, but still focusable so the reason is announced.
          <label key={p.key} className={prefs[p.key] ? "row" : "row muted"}>
            <span className="grow">{t(p.key)}</span>
            <input
              type="checkbox"
              checked={prefs[p.key]}
              aria-disabled={!demo || undefined}
              aria-describedby={noteId}
              style={demo ? undefined : { cursor: "not-allowed" }}
              onChange={(e) => {
                if (demo) setPrefs((s) => ({ ...s, [p.key]: e.target.checked }));
              }}
            />
          </label>
        ))}
      </fieldset>
      <div id={noteId} className="small muted">
        {demo ? t("prefsDemo") : t("prefsOff")}
      </div>
      {quiet && (
        <div className="card pad s13 sub">
          <b style={{ color: "var(--ink)" }}>{t("quietTitle")}</b> {quiet[locale]}
        </div>
      )}
      <div className="small muted">{t("lockNote")}</div>
      <div style={{ marginTop: "auto", alignSelf: "center" }}>
        <img className="mascot" src={mascotUrl} alt="" aria-hidden="true" style={{ width: 110 }} />
      </div>
    </aside>
  );
}
