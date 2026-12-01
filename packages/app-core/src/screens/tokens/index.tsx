import { formatVnd } from "@dewee/core";
import { Button, Chip, logoUrl, mascotConciergeUrl, mascotUrl, Tag, TrustBadge } from "@dewee/ui";
import "../../features/start/start.css";
import { useT } from "../../runtime";
import { tokensMessages } from "./messages";
import { Swatches, TOKEN_GROUPS, useDocumentTheme } from "./token-swatches";

/** Brand & tokens reference (design board 32), rendered from the live design tokens. */
export default function TokensScreen() {
  const t = useT(tokensMessages);
  const theme = useDocumentTheme();
  return (
    <main className="main">
      <div className="st-page" style={{ gap: 26 }}>
        <span className="drum-face strong" aria-hidden="true" style={{ width: 900, right: -300, top: -360 }} />
        <div style={{ position: "relative" }}>
          <div className="eyebrow">— {t("eyebrow")}</div>
          <h1 className="h1" style={{ fontSize: 44, marginTop: 6 }} lang="vi">
            {t("title")} <span className="em">{t("titleEm")}</span>
          </h1>
          <p className="sub" style={{ maxWidth: "66ch" }}>
            {t("lead")}
          </p>
          <p className="small muted" role="status">
            {t("theme", { theme: theme === "dark" ? t("dark") : t("light") })}
          </p>
        </div>
        <div className="tile-band" aria-hidden="true" />

        <div className="st-grid" style={{ gap: 22 }}>
          <section className="card pad col" style={{ gap: 14 }}>
            <b>{t("lockups")}</b>
            <span className="brand">
              <img src={logoUrl} alt="" style={{ width: 46, height: 38 }} />
              <b style={{ fontSize: 30 }}>dewee</b>
            </span>
            <div className="row wrap" style={{ gap: 14, alignItems: "flex-end" }}>
              {[64, 32, 16].map((size) => (
                <img key={size} src={logoUrl} alt={t("appIcon", { size })} style={{ width: size }} />
              ))}
              <span className="small muted">{t("oneMark")}</span>
            </div>
          </section>
          <section className="card pad col" style={{ gap: 10 }}>
            <b>{t("mascots")}</b>
            <div className="row wrap" style={{ gap: 12, alignItems: "flex-end" }}>
              {[
                { src: mascotUrl, label: t("greeting") },
                { src: mascotConciergeUrl, label: t("support") },
              ].map((m) => (
                <div key={m.label} className="col" style={{ gap: 4, alignItems: "center" }}>
                  <img className="mascot" src={m.src} alt="" aria-hidden="true" style={{ width: 64 }} />
                  <span className="small muted">{m.label}</span>
                </div>
              ))}
            </div>
            <div className="small muted">{t("moreMoods")}</div>
            <div className="small muted">{t("mascotRule")}</div>
          </section>
          <section className="card col" style={{ overflow: "hidden", gap: 0 }}>
            <div className="pad">
              <b>{t("drum")}</b>
            </div>
            <div className="row" style={{ gap: 0, height: 170 }}>
              <div className="grow" style={{ position: "relative", height: "100%", overflow: "hidden", background: "var(--paper-2)" }}>
                <span className="drum-face strong" aria-hidden="true" style={{ width: 340, left: -40, top: -90 }} />
              </div>
              <div
                className="grow"
                style={{ position: "relative", height: "100%", overflow: "hidden", background: "var(--paper)" }}
                data-theme="dark"
              >
                <span className="drum-face" aria-hidden="true" style={{ width: 340, right: -120, top: -60 }} />
              </div>
            </div>
            <div className="pad small muted">{t("drumNote")}</div>
          </section>
        </div>

        <div className="st-grid" style={{ gap: 22 }}>
          <section className="col">
            <b>{t("paperInk")}</b>
            <Swatches names={TOKEN_GROUPS.paperInk} theme={theme} />
          </section>
          <section className="col">
            <b>{t("accentState")}</b>
            <Swatches names={TOKEN_GROUPS.accentState} theme={theme} extra={{ label: t("highlightClass"), className: "hl" }} />
          </section>
          <section className="col">
            <b>{t("inkSoft")}</b>
            <Swatches names={TOKEN_GROUPS.inkSoft} theme={theme} />
          </section>
        </div>

        <section className="col" style={{ position: "relative" }}>
          <b>{t("type")}</b>
          <div className="h1" style={{ fontSize: 34 }}>
            {t("typeSerif")} <span className="em">{t("typeSerifEm")}</span> {t("typeSerifEnd")}
          </div>
          <div style={{ fontSize: 16 }}>{t("typeSans")}</div>
          <div className="eyebrow">— JetBrains Mono · 0123456789 · {formatVnd(1_234_567)}</div>
          <div className="sign" style={{ fontSize: 32 }}>
            {t("typeSign")}
          </div>
        </section>

        <section className="col" style={{ position: "relative" }}>
          <b>{t("components")}</b>
          <div className="row wrap" style={{ gap: 10 }}>
            <Button variant="primary">{t("primary")}</Button>
            <Button>{t("secondary")}</Button>
            <Button variant="success">{t("accept")}</Button>
            <Button variant="danger">{t("destructive")}</Button>
            <Chip>{t("running")}</Chip>
            <TrustBadge trust="official">{t("official")}</TrustBadge>
            <TrustBadge trust="community">{t("community")}</TrustBadge>
            <TrustBadge trust="mcp">{t("mcpApp")}</TrustBadge>
            <Tag bronze>{t("shared")}</Tag>
            <span className="seal" aria-hidden="true">
              10
            </span>
            <span className="sr">{t("sealLabel")}</span>
          </div>
        </section>
      </div>
    </main>
  );
}
