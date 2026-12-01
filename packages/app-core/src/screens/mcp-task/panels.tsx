import { formatVnd } from "@dewee/core";
import { Icon, mascotUrl, StateNotice } from "@dewee/ui";
import { useId } from "react";
import { workMessages } from "../../features/work/messages";
import { GuardedButton } from "../../features/work/parts";
import { useT } from "../../runtime";
import { mcpTaskMessages } from "./messages";

/**
 * MCP App frame. The isolated app host is dark in this build: the trusted chrome
 * renders, the app's own content never does, and no app code is loaded.
 */
export function McpAppFrame({ title }: { title: string }) {
  const t = useT(mcpTaskMessages);
  const offId = useId();
  return (
    <section aria-label={t("appRegion")} className="widget" style={{ maxWidth: "none" }}>
      <div className="whead">
        <span className="trust mcp">{t("appBadge")}</span>
        <b className="grow">{title}</b>
        <GuardedButton small blocked describedBy={offId}>
          <Icon name="expand" size={12} />
          {t("openPanel")}
        </GuardedButton>
      </div>
      <div style={{ padding: 16 }}>
        <StateNotice tone="warn" title={t("appOff")} body={<span id={offId}>{t("appOffBody")}</span>} />
      </div>
      <div className="wfoot">
        <Icon name="lock" size={12} />
        {t("appFooter")}
      </div>
    </section>
  );
}

export function NextStep({ title }: { title: string }) {
  const t = useT(mcpTaskMessages);
  return (
    <section className="card pad row wrap" style={{ borderStyle: "dashed" }}>
      <div className="grow">
        <b>{t("nextTitle", { title })}</b>
        <div className="s13 muted">{t("nextBody")}</div>
      </div>
      <span className="mono small muted">{t("queued")}</span>
    </section>
  );
}

/** Sample authority framing; supplied only by a demo runtime. */
type Authority = typeof import("./demo").DEMO_AUTHORITY;

/** What the run may do and where results go. */
export function AuthorityPanel({ authority }: { authority?: Authority }) {
  const t = useT(mcpTaskMessages);
  const tw = useT(workMessages);
  const you = tw("you");
  return (
    <aside
      className="panel"
      aria-labelledby="authority-title"
      style={{ flex: "1 1 260px", maxWidth: 320, padding: 22, display: "flex", flexDirection: "column", gap: 12 }}
    >
      <h2 id="authority-title" className="eyebrow" style={{ margin: 0 }}>
        {t("authority")}
      </h2>
      {authority ? (
        <>
          <ul className="col s13 sub" style={{ listStyle: "none", margin: 0, padding: 0, gap: 6 }}>
            <li>{t("actsFor", { who: you })}</li>
            <li>{t("canRead", { what: authority.canRead })}</li>
            <li>{authority.gated}</li>
            <li>{t("budget", { pct: authority.budgetPct, cap: formatVnd(authority.budgetCapVnd) })}</li>
          </ul>
          <div className="small muted" style={{ borderTop: "1px solid var(--rule)", paddingTop: 12 }}>
            {t("results", { room: authority.room, who: you })}
          </div>
        </>
      ) : (
        <p className="small muted" style={{ margin: 0 }}>
          {t("authorityOff")}
        </p>
      )}
      <div style={{ marginTop: "auto", alignSelf: "center" }}>
        <img className="mascot" src={mascotUrl} alt="" aria-hidden="true" style={{ width: 110 }} />
      </div>
    </aside>
  );
}
