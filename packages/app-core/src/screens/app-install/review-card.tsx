import { Button, Chip, DemoBadge, Eyebrow, Icon } from "@dewee/ui";
import { AppIcon, ContributionList, OffButton, OffNotice, TrustLabel, useLocalized } from "../../features/apps/components";
import { appsMessages } from "../../features/apps/messages";
import type { CatalogEntry, InstallReview } from "../../features/apps/types";
import { useT } from "../../runtime";
import { installMessages } from "./messages";

const OFF_ID = "app-install-off";
/** Marks the review card so Escape inside it closes the review. */
export const REVIEW_CARD_ATTR = "data-install-review";
const WORKSPACE = "__workspace__";
const COLUMN = { padding: "20px 24px", gap: 12, background: "var(--surface)" } as const;

function Provenance({ entry, review }: { entry: CatalogEntry; review: InstallReview }) {
  const t = useT(installMessages);
  return (
    <div className="row small muted wrap" style={{ gap: 8, marginTop: 4 }}>
      <TrustLabel trust={entry.trust} />
      <span>{t("byPublisher", { publisher: entry.publisher })}</span>
      <span className="mono">{t("version", { version: entry.version })}</span>
      <Chip tone={review.digestVerified ? "ok" : "bad"}>{review.digestVerified ? t("digestVerified") : t("digestUnverified")}</Chip>
      {!review.signedByPublisher && <Chip tone="bad">{t("unsigned")}</Chip>}
    </div>
  );
}

/**
 * Requested permissions, read-only: granting them ships dark. Required ones show as
 * requested; optional ones show as not granted, which is what an install would default to.
 */
function Permissions({ review }: { review: InstallReview }) {
  const t = useT(installMessages);
  const pick = useLocalized();
  return (
    <fieldset className="col" style={{ border: 0, margin: 0, padding: 0, gap: 10 }} disabled aria-describedby={OFF_ID}>
      <legend className="sr">{t("willBeAbleTo")}</legend>
      {review.permissions.map((p) => (
        <label key={p.id} className="row s13">
          <input type="checkbox" checked={!p.optional} readOnly disabled />
          <span className="grow">{pick(p.label)}</span>
          <Chip tone={p.optional ? "warn" : "neutral"}>{p.optional ? t("optional") : t("required")}</Chip>
        </label>
      ))}
    </fieldset>
  );
}

export function ReviewCard({ entry, review, onClose }: { entry: CatalogEntry; review: InstallReview; onClose: () => void }) {
  const t = useT(installMessages);
  const ta = useT(appsMessages);
  const pick = useLocalized();
  // Choosing a scope ships dark, so the review shows the narrowest default: the first room.
  const scope = review.rooms[0] ?? WORKSPACE;
  const scopeLabel = scope === WORKSPACE ? t("wholeWorkspace") : `# ${scope}`;
  return (
    <section
      {...{ [REVIEW_CARD_ATTR]: "" }}
      className="card float"
      aria-labelledby="install-title"
      style={{ width: "100%", maxWidth: 820, overflow: "hidden", flex: "none" }}
    >
      <div className="row" style={{ padding: "20px 24px", borderBottom: "1px solid var(--rule)", gap: 16, alignItems: "flex-start" }}>
        <AppIcon name={entry.name} mono={entry.mono} color={entry.color} iconUrl={entry.iconUrl} size={56} />
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            <Eyebrow>{t("eyebrow")}</Eyebrow>
            <DemoBadge label={ta("demo")} title={ta("demoTitle")} />
          </div>
          <h1 className="h2" id="install-title" style={{ margin: 0 }}>
            {entry.name}
          </h1>
          <Provenance entry={entry} review={review} />
        </div>
        <Button variant="ghost" aria-label={t("close")} title={t("close")} onClick={onClose}>
          <Icon name="close" size={16} />
        </Button>
      </div>
      {/* A 1px gap over the rule colour draws the divider whether the columns sit side by side or stack. */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(340px, 100%), 1fr))",
          gap: 1,
          background: "var(--rule)",
        }}
      >
        <section className="col" style={COLUMN} aria-labelledby="install-adds">
          <b id="install-adds">{t("addsTo")}</b>
          <ContributionList items={review.contributes} />
          <div className="small muted">{pick(review.isolation)}</div>
          {entry.trust === "community" && <OffNotice id="install-isolated-off" reason={t("isolatedOff")} />}
        </section>
        <section className="col" style={COLUMN} aria-labelledby="install-perms">
          <b id="install-perms">{t("willBeAbleTo")}</b>
          <Permissions review={review} />
          <div className="row s13 wrap">
            <span className="grow">{t("network")}</span>
            {review.network.length ? (
              <span className="mono small">{review.network.join(", ")}</span>
            ) : (
              <span className="small muted">{t("noNetwork")}</span>
            )}
          </div>
          <div className="row s13 wrap">
            <label className="grow" htmlFor="install-scope">
              {t("whoCanUse")}
            </label>
            <select
              id="install-scope"
              className="input"
              value={scope}
              disabled
              aria-describedby={OFF_ID}
              style={{ width: "auto", padding: "5px 10px" }}
            >
              {review.rooms.map((r) => (
                <option key={r} value={r}>
                  {t("roomOnly", { room: r })}
                </option>
              ))}
              <option value={WORKSPACE}>{t("wholeWorkspace")}</option>
            </select>
          </div>
        </section>
      </div>
      <div className="col" style={{ padding: "14px 24px", borderTop: "1px solid var(--rule)", gap: 10, background: "var(--paper-2)" }}>
        <span className="small sub">{t("footer", { version: entry.version, days: review.retentionDays })}</span>
        <span className="small muted">{t("grantsNothing")}</span>
        <OffNotice id={OFF_ID} reason={ta("installOff")} />
        <div className="row wrap" style={{ gap: 12, justifyContent: "flex-end" }}>
          <Button variant="ghost" onClick={onClose}>
            {t("cancel")}
          </Button>
          <OffButton variant="primary" label={t("installFor", { scope: scopeLabel })} reasonId={OFF_ID} reason={ta("installOff")} />
        </div>
      </div>
    </section>
  );
}
