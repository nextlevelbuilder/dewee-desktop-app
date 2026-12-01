import { Button, Chip, TrustBadge } from "@dewee/ui";
import { OffButton, OffNotice, PAGE_STYLE, PageHeader } from "../../features/apps/components";
import { useRuntime, useT } from "../../runtime";
import { sdkMessages } from "./messages";

const REPO_DOCS = "https://github.com/nextlevelbuilder/dewee-desktop-app/blob/main/docs";
const LINKS = {
  linkPlugins: `${REPO_DOCS}/PLUGIN-COMPATIBILITY.md`,
  linkMcp: `${REPO_DOCS}/MCP.md`,
  linkAgentPlugins: "https://agent-plugins.org/",
} as const;

/** Static example. The shape is a proposal; it is never parsed or validated here. */
const MANIFEST = `{
  "id": "agentwiki.docs",
  "version": "1.4.0",
  "renderer": "catalog",
  "contributes": {
    "dock":       { "title": "AgentWiki", "width": 340 },
    "widgets":    ["wiki.page-card"],
    "commands":   ["/wiki"],
    "agentTools": ["wiki_search", "wiki_save"]
  },
  "permissions": {
    "room":    ["messages:on-command"],
    "network": ["agentwiki.cc"]
  },
  "fallbackText": "Wiki page {{title}}"
}`;

const SURFACES = ["dock", "message.widget", "room.pin", "composer.command", "inbox.card", "settings.section"] as const;
const STEPS = ["validate", "sign", "submit", "review"] as const;
const TOOLS_OFF = "app-sdk-tools-off";
const SUBMIT_OFF = "app-sdk-submit-off";

function ExternalLink({ labelKey }: { labelKey: keyof typeof LINKS }) {
  const t = useT(sdkMessages);
  const { openExternal } = useRuntime();
  return (
    <Button small variant="ghost" onClick={() => openExternal(LINKS[labelKey])} aria-label={`${t(labelKey)} (${t("opensExternal")})`}>
      {t(labelKey)} ↗
    </Button>
  );
}

export default function AppSdkScreen() {
  const t = useT(sdkMessages);
  const { openExternal } = useRuntime();
  return (
    <main className="main" style={PAGE_STYLE}>
      <PageHeader
        eyebrow={t("eyebrow")}
        title={
          <>
            {t("titleStart")} <span className="em">{t("titleEm")}</span> {t("titleEnd")}
          </>
        }
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <Button onClick={() => openExternal(LINKS.linkPlugins)} aria-label={`${t("docs")} (${t("opensExternal")})`}>
              {t("docs")} ↗
            </Button>
            <OffButton variant="primary" label={t("newApp")} reasonId={TOOLS_OFF} reason={t("toolsOff")} />
          </div>
        }
      />
      <OffNotice id={TOOLS_OFF} reason={t("toolsOff")} />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(420px, 100%), 1fr))", gap: 16 }}>
        <section className="card" style={{ overflow: "hidden" }} aria-labelledby="sdk-manifest">
          <div className="row" style={{ padding: "10px 14px", background: "var(--paper-3)" }}>
            <span className="mono s13 grow" id="sdk-manifest">
              dewee.app.json <span className="sr">{t("manifestLabel")}</span>
            </span>
            <Chip tone="neutral">{t("proposal")}</Chip>
          </div>
          <pre className="mono small" style={{ margin: 0, padding: 14, lineHeight: 1.7, overflowX: "auto", color: "var(--ink-2)" }}>
            <code>{MANIFEST}</code>
          </pre>
          <div className="small muted" style={{ padding: "0 14px 12px" }}>
            {t("manifestNote")}
          </div>
        </section>
        <div className="col" style={{ gap: 14 }}>
          <section className="card pad col" aria-labelledby="sdk-surfaces">
            <b id="sdk-surfaces">{t("surfacesTitle")}</b>
            {SURFACES.map((s) => (
              <div key={s} className="row s13">
                <span className="tag">{s}</span>
                <span className="grow">{t(`surface_${s}`)}</span>
              </div>
            ))}
          </section>
          <section className="card pad col" aria-labelledby="sdk-ui">
            <b id="sdk-ui">{t("uiTitle")}</b>
            <div className="row s13 wrap">
              <TrustBadge trust="official">CATALOG</TrustBadge>
              <span className="grow">{t("ui_catalog")}</span>
            </div>
            <div className="row s13 wrap">
              <TrustBadge trust="community">ISOLATED APP</TrustBadge>
              <span className="grow">{t("ui_isolated")}</span>
              <Chip tone="warn">{t("isolatedOff")}</Chip>
            </div>
            <div className="row s13 wrap">
              <TrustBadge trust="mcp">MCP APP</TrustBadge>
              <span className="grow">{t("ui_mcp")}</span>
            </div>
          </section>
        </div>
      </div>
      <section className="card pad row wrap" style={{ gap: 16 }} aria-labelledby="sdk-preview">
        <div className="grow" style={{ minWidth: 260 }}>
          <b id="sdk-preview">{t("previewTitle")}</b>
          <div className="s13 sub">{t("previewBody")}</div>
        </div>
        <div className="col" style={{ gap: 8 }}>
          <span className="eyebrow">{t("publishTitle")}</span>
          <ol className="row wrap small" style={{ listStyle: "none", margin: 0, padding: 0, gap: 8 }}>
            {STEPS.map((step, i) => (
              <li key={step} className="chip chip-n">
                {i + 1} {t(`step_${step}`)}
              </li>
            ))}
          </ol>
          <div className="row wrap" style={{ gap: 8 }}>
            <OffButton small label={t("submit")} reasonId={SUBMIT_OFF} reason={t("submitOff")} />
            <span className="small muted" id={SUBMIT_OFF} style={{ maxWidth: 420 }}>
              {t("submitOff")}
            </span>
          </div>
        </div>
      </section>
      <section className="row wrap small" aria-labelledby="sdk-standards" style={{ gap: 6 }}>
        <span className="eyebrow" id="sdk-standards">
          {t("standardsTitle")}
        </span>
        <ExternalLink labelKey="linkAgentPlugins" />
        <ExternalLink labelKey="linkMcp" />
        <ExternalLink labelKey="linkPlugins" />
      </section>
    </main>
  );
}
