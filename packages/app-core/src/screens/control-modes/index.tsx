import { Button, Chip, Icon, logoUrl } from "@dewee/ui";
import { useId } from "react";
import { Link } from "react-router";
import { OffNotice, stopKeys, TrustedPreview } from "../../features/sharing/parts";
import { StopBar } from "../../features/sharing/stop-bar";
import { useT } from "../../runtime";
import { controlModesMessages } from "./messages";

function Heading({ id, eyebrow, title, em }: { id: string; eyebrow: string; title: string; em: string }) {
  return (
    <>
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h2 id={id} className="h1" style={{ marginTop: 6 }}>
          {title} <span className="em">{em}</span>
        </h2>
      </div>
      <div className="tile-band thin" aria-hidden="true" />
    </>
  );
}

function ModeB() {
  const t = useT(controlModesMessages);
  const keys = stopKeys();
  return (
    <section className="sh-primary" aria-labelledby="mode-b" style={{ borderRight: "1px solid var(--rule)", flex: "1 1 460px" }}>
      <Heading id="mode-b" eyebrow={t("bEyebrow")} title={t("bTitle")} em={t("bTitleEm")} />
      <TrustedPreview label={t("consentLabel")}>
        <div className="card float pad col drum-corner" style={{ gap: 12, padding: 20 }}>
          <div className="row small" style={{ color: "var(--accent-ink)", fontWeight: 600 }}>
            <img src={logoUrl} alt="" style={{ width: 22 }} />
            {t("brandLine")}
          </div>
          <b style={{ fontSize: 16 }}>{t("consentTitle")}</b>
          <div className="s13 sub">{t("consentBody")}</div>
          <div className="row wrap">
            <Chip tone="neutral">{t("chipApp")}</Chip>
            <Chip tone="neutral">{t("chipTime")}</Chip>
            <Chip tone="neutral">{t("chipNo")}</Chip>
          </div>
          <div className="row">
            <Button className="grow" disabled style={{ justifyContent: "center" }}>
              {t("notNow")}
            </Button>
            <Button variant="primary" className="grow" disabled style={{ justifyContent: "center" }}>
              {t("handOver")}
            </Button>
          </div>
        </div>
      </TrustedPreview>
      <section className="col" aria-label={t("activeLabel")} style={{ gap: 8 }}>
        <div className="sh-preview-label">
          <Chip tone="neutral">{t("activeCaption")}</Chip>
        </div>
        <div className="card pad col" inert>
          <div className="row">
            <span className="cu-dot" aria-hidden="true" style={{ background: "var(--seal)" }} />
            <b>{t("activeTitle")}</b>
            <span className="mono small muted" style={{ marginLeft: "auto" }}>
              {t("activeLeft", { time: "10:00" })}
            </span>
          </div>
          <div className="s13 sub">{t("activeBody")}</div>
          <div className="row">
            <Button disabled>{t("pause")}</Button>
            <Button className="cu-stop-outline" disabled>
              {t("stop", { keys })}
            </Button>
          </div>
        </div>
      </section>
      <div className="small muted">{t("autoStop")}</div>
    </section>
  );
}

function ModeC({ reasonId }: { reasonId: string }) {
  const t = useT(controlModesMessages);
  const policy = [
    ["lifetime", "lifetimeVal"],
    ["network", "networkVal"],
    ["files", "filesVal"],
    ["cost", "costVal"],
  ] as const;
  return (
    <section id="mode-c" className="sh-primary" aria-labelledby="mode-c-title" style={{ background: "var(--paper-2)", flex: "1 1 460px" }}>
      <Heading id="mode-c-title" eyebrow={t("cEyebrow")} title={t("cTitle")} em={t("cTitleEm")} />
      <OffNotice id={`${reasonId}-c`} title={t("later")} body={t("cNotice")} />
      <div className="card" style={{ overflow: "hidden" }}>
        <div className="row" style={{ padding: "10px 14px", borderBottom: "1px solid var(--rule)" }}>
          <b className="grow">{t("desktop")}</b>
          <Chip tone="neutral">{t("later")}</Chip>
        </div>
        <div className="cu-liveview mono small">
          <span className="drum-face night" aria-hidden="true" style={{ width: 420 }} />
          <span style={{ position: "relative" }}>{t("liveView")}</span>
        </div>
        <div className="row wrap" style={{ padding: "10px 14px" }}>
          <span className="small sub grow">{t("stepHint")}</span>
          <Button small disabled aria-describedby={`${reasonId}-c`}>
            {t("pause")}
          </Button>
          <Button small disabled aria-describedby={`${reasonId}-c`} style={{ color: "var(--danger)" }}>
            {t("stopDelete")}
          </Button>
        </div>
      </div>
      <dl className="card pad col s13" aria-label={t("policy")} style={{ margin: 0 }}>
        {policy.map(([k, v]) => (
          <div key={k} className="row">
            <dt className="grow">{t(k)}</dt>
            <dd style={{ margin: 0 }}>{t(v)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export default function ControlModesScreen() {
  const t = useT(controlModesMessages);
  const reasonId = useId();
  return (
    <main className="main">
      <StopBar reasonId={reasonId} />
      <div style={{ padding: "14px 30px 0" }} className="col">
        <h1 className="sr">{t("pageTitle")}</h1>
        <Link to="/devices" className="row small" style={{ gap: 4, alignSelf: "flex-start" }}>
          <Icon name="back" size={14} />
          {t("back")}
        </Link>
        <OffNotice id={reasonId} />
      </div>
      <div className="sh-split">
        <ModeB />
        <ModeC reasonId={reasonId} />
      </div>
    </main>
  );
}
