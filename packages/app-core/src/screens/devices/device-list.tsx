import type { Locale, Vars } from "@dewee/core";
import { Chip, Skeleton, StateNotice } from "@dewee/ui";
import { Link, useLocation } from "react-router";
import { type DeviceView, deviceStatus, knownPermissions } from "../../features/sharing/devices";
import { formatRelative } from "../../features/sharing/format";
import { groupGrants } from "../../features/sharing/grants";
import { ReasonButton } from "../../features/sharing/parts";
import { useDevices } from "../../features/sharing/use-devices";
import { useDeviceGrants } from "../../features/sharing/use-grants";
import { safeReturnPath } from "../../features/work/return-path";
import { useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction, useRetryInPlace } from "../../shared/retry-action";
import { GrantList, grantGroupId } from "./grant-list";
import { devicesMessages } from "./messages";

type T = (key: keyof typeof devicesMessages.en, vars?: Vars) => string;

const PERM_KEYS = { screen: "permScreen", accessibility: "permAccessibility" } as const;

/** States only what the payload reports; unknown facts are left out of the line. */
function detailLine(d: DeviceView, t: T, locale: Locale): string {
  if (d.desktopControl === false) return t("limitedDetail");
  if (d.online === false) {
    const parts = [t("enrolled"), d.activeGrants === 0 ? t("noGrants") : null];
    if (d.lastSeenAt) parts.push(t("lastSeen", { when: formatRelative(d.lastSeenAt, new Date(), locale) }));
    return parts.filter(Boolean).join(" · ");
  }
  const perms = knownPermissions(d.permissions).map((p) => t(PERM_KEYS[p]));
  const parts = [perms.length ? t("allowed", { perms: perms.join(" + ") }) : t("enrolled")];
  if (d.brokerVersion) parts.push(t("broker", { version: d.brokerVersion }));
  return parts.join(" · ");
}

function statusLabel(status: NonNullable<ReturnType<typeof deviceStatus>>, t: T): string {
  if (status.kind === "grants") return t(status.count === 1 ? "grantsOne" : "grantsMany", { count: status.count });
  return t(status.kind);
}

/**
 * The device's Grants button moves focus to its group in the grants section below, once
 * that section lists grants for it; until then it stays off with the screen's reason.
 */
function DeviceRow({ device, reasonId, hasGrants }: { device: DeviceView; reasonId: string; hasGrants: boolean }) {
  const t = useT(devicesMessages);
  const locale = useLocale();
  const status = deviceStatus(device);
  const showGrants = () => {
    const heading = document.getElementById(grantGroupId(device.id));
    heading?.scrollIntoView?.({ block: "start" });
    heading?.focus();
  };
  return (
    <li className="card pad row wrap">
      <div className="grow" style={{ minWidth: 220 }}>
        <b>
          {device.name}
          {device.osLabel ? ` · ${device.osLabel}` : ""}
        </b>
        <div className="small muted">{detailLine(device, t, locale)}</div>
      </div>
      {status && <Chip tone={status.tone}>{statusLabel(status, t)}</Chip>}
      <ReasonButton small off={!hasGrants} reasonId={reasonId} aria-label={t("grantsFor", { name: device.name })} onClick={showGrants}>
        {t("grants")}
      </ReasonButton>
    </li>
  );
}

export function DeviceList({ reasonId }: { reasonId: string }) {
  const t = useT(devicesMessages);
  const { allowed, enabled, data, queryKey, error, isError, isFetching, errorUpdateCount, refetch } = useDevices();
  const grants = useDeviceGrants(data !== undefined);
  const withGrants = new Set(groupGrants(grants.data?.grants ?? [], [], grants.desktop).map((g) => g.deviceId));
  const location = useLocation();
  // A person's Try again keeps this notice (and the focused button) in place while it runs.
  const shown = useRetryInPlace({ queryKey, error, isError, isFetching, errorUpdateCount, refetch });
  // Read against the connection on every render, so a sign-out while the notice is shown
  // turns an ambiguous denial into "sign in again", as the query's retry rule does.
  const failure = useReadFailure(shown.error);
  if (!allowed) return <StateNotice title={t("hiddenTitle")} body={t("hiddenBody")} />;
  if (!enabled) return <StateNotice title={t("noSessionTitle")} body={t("noSessionBody")} />;
  if (shown.failed) {
    const { kind, retryable, noAnswer } = failure;
    if (kind === "signed-out") {
      // Sign in again, then come back to this exact page (path, query and hash), as long
      // as it is a safe app path; otherwise sign-in falls back to its own default.
      const from = safeReturnPath(`${location.pathname}${location.search}${location.hash}`);
      return (
        <StateNotice
          title={t("expiredTitle")}
          body={t("expiredBody")}
          action={
            <Link className="btn-p btn-sm" to="/login" state={from ? { from } : undefined}>
              {t("signInAgain")}
            </Link>
          }
        />
      );
    }
    if (kind === "not-member") return <StateNotice tone="bad" title={t("revokedTitle")} body={t("revokedBody")} />;
    if (kind === "denied") return <StateNotice tone="bad" title={t("deniedTitle")} body={t("deniedBody")} />;
    if (kind === "unreadable") return <StateNotice tone="bad" title={t("unreadableTitle")} body={t("unreadableBody")} />;
    // Everything else (not found, rate limited, unavailable, unknown): Try again only
    // when asking again can help, after any wait the server asked for. "Check your
    // connection" only when no server answer arrived; a server that answered gets words
    // that do not blame the connection.
    if (!retryable) return <StateNotice tone="bad" title={t("errorTitle")} body={t("errorFinalBody")} />;
    return (
      <StateNotice
        tone="bad"
        title={t("errorTitle")}
        body={t(noAnswer ? "errorBody" : "errorAnsweredBody")}
        action={<RetryAction failure={failure} error={shown.error} onRetry={shown.retry} busy={shown.busy} className="btn btn-sm" />}
      />
    );
  }
  if (!data)
    return (
      <div className="card pad">
        <span className="sr">{t("loading")}</span>
        <Skeleton lines={3} />
      </div>
    );
  if (data.devices.length === 0)
    return (
      <StateNotice
        title={t("emptyTitle")}
        body={t("emptyBody")}
        action={
          <ReasonButton variant="primary" small off reasonId={reasonId}>
            {t("enrol")}
          </ReasonButton>
        }
      />
    );
  return (
    <>
      <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {data.devices.map((d) => (
          <DeviceRow key={d.id} device={d} reasonId={reasonId} hasGrants={withGrants.has(d.id)} />
        ))}
      </ul>
      {data.skipped > 0 && (
        <div className="small sub" role="note">
          {t(data.skipped === 1 ? "skippedOne" : "skippedMany", { count: data.skipped })}
        </div>
      )}
      {/* No grants section at all while the grants routes are not reported. */}
      {grants.enabled && (
        <>
          <h2 className="divider eyebrow" style={{ margin: 0 }}>
            {t("grants")}
          </h2>
          <GrantList devices={data.devices} />
        </>
      )}
    </>
  );
}
