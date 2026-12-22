import { Chip, formatShortcut } from "@dewee/ui";
import { useId } from "react";
import { Link } from "react-router";
import { LocalDemoBadge, OFF_STYLE, OffNotice, ReasonButton, TrustedPreview } from "../../features/sharing/parts";
import { StopBar } from "../../features/sharing/stop-bar";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { STOP_SHORTCUT } from "../../shell/device-control";
import { DeviceList } from "./device-list";
import { DEVICES_HEADING_ID } from "./grant-list";
import { devicesMessages } from "./messages";

function ModeCards() {
  const t = useT(devicesMessages);
  return (
    <nav className="sh-grid" aria-label={t("modes")}>
      <div className="card pad" style={{ border: "1.5px solid var(--accent)" }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="mono small" style={{ color: "var(--accent-ink)" }}>
            {t("modeA")}
          </span>
          <Chip>{t("modeDefault")}</Chip>
        </div>
        <b>{t("modeATitle")}</b>
        <div className="s13 sub">{t("modeABody")}</div>
      </div>
      <Link className="card pad sh-card-link" to="/devices/modes">
        <div className="mono small muted">{t("modeB")}</div>
        <b>{t("modeBTitle")}</b>
        <div className="s13 sub">{t("modeBBody")}</div>
      </Link>
      <Link className="card pad sh-card-link" to="/devices/modes" style={{ borderStyle: "dashed" }}>
        <div className="mono small muted">{t("modeC")}</div>
        <b>{t("modeCTitle")}</b>
        <div className="s13 sub">{t("modeCBody")}</div>
      </Link>
    </nav>
  );
}

function ConsentPreview() {
  const t = useT(devicesMessages);
  const noteId = useId();
  const rows = [
    ["kvTask", "kvTaskVal"],
    ["kvOnly", "kvOnlyVal"],
    ["kvCan", "kvCanVal"],
    ["kvCannot", "kvCannotVal"],
    ["kvDuration", "kvDurationVal"],
  ] as const;
  return (
    <TrustedPreview label={t("consentLabel")} noteId={noteId}>
      <div className="h2">
        {/* A static preview with no real request, so no agent is named. */}
        {t("consentBefore", { agent: t("previewAgent") })} <span className="em">{t("consentEm")}</span> {t("consentAfter")}
      </div>
      <dl className="sh-kv s13" style={{ margin: 0 }}>
        {rows.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt className="muted">{t(k)}</dt>
            <dd style={{ margin: 0 }}>{t(v)}</dd>
          </div>
        ))}
      </dl>
      <label className="row s13 sub">
        <input type="checkbox" checked={false} aria-disabled="true" aria-describedby={noteId} style={OFF_STYLE} onChange={() => {}} />
        {t("watchOnly")}
      </label>
      <div className="row">
        <ReasonButton className="grow" off reasonId={noteId} style={{ justifyContent: "center" }}>
          {t("dontAllow")}
        </ReasonButton>
        <ReasonButton variant="primary" className="grow" off reasonId={noteId} style={{ justifyContent: "center" }}>
          {t("allow")}
        </ReasonButton>
      </div>
      <div className="small muted">{t("consentFoot", { keys: formatShortcut(STOP_SHORTCUT) })}</div>
    </TrustedPreview>
  );
}

export default function DevicesScreen() {
  const t = useT(devicesMessages);
  const { demo } = useRuntime();
  // With the devices group served, this screen can revoke, so "read-only" would be untrue.
  const served = useAvailability("device-grants") === "live";
  const reasonId = useId();
  return (
    <main className="main">
      <StopBar reasonId={reasonId} />
      <div className="sh-split">
        <div className="sh-primary">
          <span className="drum-face" aria-hidden="true" style={{ width: 600, right: -260, top: -260 }} />
          <div className="row wrap" style={{ alignItems: "flex-end", gap: 16, position: "relative" }}>
            <div className="grow">
              <div className="row wrap">
                <div className="eyebrow">{t("eyebrow")}</div>
                {demo && <LocalDemoBadge />}
              </div>
              <h1 className="h1" style={{ marginTop: 6 }}>
                {t("title")} <span className="em">{t("titleEm")}</span>
              </h1>
            </div>
            <ReasonButton variant="primary" off reasonId={reasonId}>
              {t("enrol")}
            </ReasonButton>
          </div>
          <div className="tile-band thin" aria-hidden="true" />
          <OffNotice id={reasonId} {...(served ? { title: t("offTitle"), body: t("offBody") } : {})} />
          <ModeCards />
          <h2 id={DEVICES_HEADING_ID} className="divider eyebrow" tabIndex={-1} style={{ margin: 0 }}>
            {t("devices")}
          </h2>
          <DeviceList reasonId={reasonId} />
          <div className="small muted">{t("activity")}</div>
        </div>
        <aside className="sh-aside">
          <ConsentPreview />
        </aside>
      </div>
    </main>
  );
}
