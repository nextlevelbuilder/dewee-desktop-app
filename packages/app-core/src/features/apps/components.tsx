import type { FeatureId } from "@dewee/core";
import { Button, Chip, DemoBadge, Eyebrow, Skeleton, StateNotice, TrustBadge } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useLocale, useT } from "../../runtime";
import { ReadRetry, useRetryInPlace } from "../../shared/retry-action";
import { useCertificateCopy } from "../start/use-certificate-warning";
import { appsMessages } from "./messages";
import type { AppsData, AppTrust, Contribution, Localized } from "./types";
import { useAppsData } from "./use-apps-data";

/** Page frame shared by the mini-app screens; padding shrinks on narrow windows. */
export const PAGE_STYLE = {
  padding: "clamp(16px, 3vw, 28px) clamp(16px, 3.5vw, 34px)",
  display: "flex",
  flexDirection: "column",
  gap: 18,
  position: "relative",
  overflowX: "hidden",
} as const;

/** Icon image or monogram tile. Decorative: the app name is always rendered next to it. */
export function AppIcon({
  name,
  mono,
  color,
  iconUrl,
  size = 44,
}: {
  name: string;
  mono: string;
  color?: string;
  iconUrl?: string;
  size?: number;
}) {
  const font = Math.max(10, Math.round(size * 0.29));
  return iconUrl ? (
    <span className="app-ic img" aria-hidden="true" title={name} style={{ width: size, height: size, flex: "none" }}>
      <img src={iconUrl} alt="" />
    </span>
  ) : (
    <span className="app-ic" aria-hidden="true" title={name} style={{ color, width: size, height: size, fontSize: font, flex: "none" }}>
      {mono}
    </span>
  );
}

const BADGE_KEY = { official: "trustOfficial", community: "trustCommunity", mcp: "trustMcp" } as const;
const LABEL_KEY = { official: "trustOfficialLabel", community: "trustCommunityLabel", mcp: "trustMcpLabel" } as const;

/**
 * Provenance as badge plus words. The compact form keeps the explanation for screen
 * readers and the tooltip; the full form shows it inline.
 */
export function TrustLabel({ trust, compact }: { trust: AppTrust; compact?: boolean }) {
  const t = useT(appsMessages);
  const label = t(LABEL_KEY[trust]);
  return (
    <span className="row" style={{ gap: 6, display: "inline-flex" }} title={label}>
      <TrustBadge trust={trust}>{t(BADGE_KEY[trust])}</TrustBadge>
      {compact ? <span className="sr">{label}</span> : <span className="small muted">{label}</span>}
    </span>
  );
}

/** Picks the current-language text of a catalog field. */
export function useLocalized() {
  const locale = useLocale();
  return (text: Localized) => text[locale];
}

export function ContributionList({ items }: { items: Contribution[] }) {
  const t = useT(appsMessages);
  const pick = useLocalized();
  return (
    <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {items.map((c) => (
        <li key={`${c.kind}-${c.detail.en}`} className="row s13">
          <span className="tag">{t(`kind_${c.kind}`)}</span>
          <span className="grow">{pick(c.detail)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Visible reason for a privileged action that ships dark. Disabled buttons point at it
 * with aria-describedby so the reason is announced, not only shown.
 */
export function OffNotice({ id, reason, children }: { id: string; reason: string; children?: ReactNode }) {
  const t = useT(appsMessages);
  return (
    <div id={id} className="row wrap small" role="note" style={{ gap: 8 }}>
      <Chip tone="warn">{t("offTitle")}</Chip>
      <span className="sub">{reason}</span>
      {children}
    </div>
  );
}

/**
 * A designed control whose action is not available here. It has no click handler and
 * never executes anything. It uses aria-disabled rather than `disabled` so keyboard and
 * screen-reader users can still reach it and hear the reason it points at. Its look comes
 * from the shared `[aria-disabled="true"]` style in @dewee/ui.
 */
export function OffButton({
  label,
  reasonId,
  reason,
  variant = "secondary",
  small,
}: {
  label: string;
  reasonId: string;
  reason: string;
  variant?: "primary" | "secondary" | "ghost";
  small?: boolean;
}) {
  return (
    <Button variant={variant} small={small} aria-disabled="true" aria-describedby={reasonId} title={reason}>
      {label}
    </Button>
  );
}

/** Page heading with the eyebrow, title and the DEMO DATA marker beside it. */
export function PageHeader({
  eyebrow,
  title,
  emphasis,
  demo,
  actions,
}: {
  eyebrow: string;
  title: ReactNode;
  emphasis?: string;
  demo?: boolean;
  actions?: ReactNode;
}) {
  const t = useT(appsMessages);
  return (
    <>
      <div className="row wrap" style={{ alignItems: "flex-end", gap: 16, position: "relative" }}>
        <div className="grow" style={{ minWidth: 240 }}>
          <div className="row" style={{ gap: 8 }}>
            <Eyebrow>— {eyebrow}</Eyebrow>
            {demo && <DemoBadge label={t("demo")} title={t("demoTitle")} />}
          </div>
          <h1 className="h1" style={{ marginTop: 6 }}>
            {title}
            {emphasis && (
              <>
                {" "}
                <span className="em">{emphasis}</span>
              </>
            )}
          </h1>
        </div>
        {actions}
      </div>
      <div className="tile-band thin" aria-hidden="true" />
    </>
  );
}

export function NotFoundNotice() {
  const t = useT(appsMessages);
  return (
    <StateNotice
      title={t("notFoundTitle")}
      body={t("notFoundBody")}
      action={
        <Link className="btn" to="/apps">
          {t("browseApps")}
        </Link>
      }
    />
  );
}

/** A state notice about a sample app, so it carries the DEMO DATA marker too. */
export function DemoStateNotice(props: Parameters<typeof StateNotice>[0]) {
  const t = useT(appsMessages);
  return (
    <div className="col" style={{ gap: 8, alignItems: "flex-start" }}>
      <DemoBadge label={t("demo")} title={t("demoTitle")} />
      <StateNotice {...props} />
    </div>
  );
}

/** Loading, error and not-available states around the demo-only apps data. */
export function AppsDataGate({
  feature,
  children,
  unavailable,
}: {
  /** Negotiated feature whose availability decides whether data may load. */
  feature: FeatureId;
  children: (data: AppsData) => ReactNode;
  /** Screen-specific wording for a server that offers no data source yet. */
  unavailable?: { title: string; body: string };
}) {
  const t = useT(appsMessages);
  const certificate = useCertificateCopy();
  const { enabled, query, queryKey } = useAppsData(feature);
  // Try again keeps the notice and its button in place while the retry runs.
  const shown = useRetryInPlace({ ...query, queryKey });
  if (!enabled) {
    return (
      <StateNotice
        title={unavailable?.title ?? t("unavailableTitle")}
        body={unavailable?.body ?? t("unavailableBody")}
        action={
          <Link className="btn" to="/">
            {t("backHome")}
          </Link>
        }
      />
    );
  }
  if (query.isPending && !shown.failed) {
    return (
      <div className="card pad col" style={{ maxWidth: 560 }}>
        <span className="sr">{t("loading")}</span>
        <Skeleton lines={4} />
      </div>
    );
  }
  if (shown.failed || !query.isSuccess) {
    return (
      <StateNotice
        tone="bad"
        title={t("loadErrorTitle")}
        body={certificate.body(t("loadErrorBody"))}
        action={<ReadRetry error={shown.error} onRetry={shown.retry} busy={shown.busy} />}
      />
    );
  }
  return <>{children(query.data)}</>;
}
