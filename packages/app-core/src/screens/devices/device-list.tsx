import type { Locale, Vars } from "@dewee/core";
import { Button, Chip, Skeleton, StateNotice } from "@dewee/ui";
import { Link, useLocation } from "react-router";
import { classifyDeviceError, type DeviceView, deviceStatus, knownPermissions } from "../../features/sharing/devices";
import { formatRelative } from "../../features/sharing/format";
import { sharingMessages } from "../../features/sharing/messages";
import { ReasonButton } from "../../features/sharing/parts";
import { useDevices } from "../../features/sharing/use-devices";
import { useConnectionState, useLocale, useT } from "../../runtime";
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

function DeviceRow({ device, reasonId }: { device: DeviceView; reasonId: string }) {
  const t = useT(devicesMessages);
  const locale = useLocale();
  const status = deviceStatus(device);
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
      <ReasonButton small off reasonId={reasonId} aria-label={t("grantsFor", { name: device.name })}>
        {t("grants")}
      </ReasonButton>
    </li>
  );
}

export function DeviceList({ reasonId }: { reasonId: string }) {
  const t = useT(devicesMessages);
  const common = useT(sharingMessages);
  const { allowed, enabled, data, error, isPending, isError, refetch } = useDevices();
  const location = useLocation();
  // Read on every render, so a sign-out while the notice is shown turns an ambiguous
  // denial into "sign in again", as the query's retry rule does.
  const connection = useConnectionState();
  if (!allowed) return <StateNotice title={t("hiddenTitle")} body={t("hiddenBody")} />;
  if (!enabled) return <StateNotice title={t("noSessionTitle")} body={t("noSessionBody")} />;
  if (isPending)
    return (
      <div className="card pad">
        <span className="sr">{t("loading")}</span>
        <Skeleton lines={3} />
      </div>
    );
  if (isError) {
    const { kind, retryable } = classifyDeviceError(error, connection);
    if (kind === "signed-out")
      return (
        <StateNotice
          title={t("expiredTitle")}
          body={t("expiredBody")}
          action={
            // Re-authenticate rather than show a denial; the sign-in screen gets this page as
            // `state.from` so it can return here once the session is current again.
            <Link className="btn-p btn-sm" to="/login" state={{ from: location.pathname }}>
              {t("signInAgain")}
            </Link>
          }
        />
      );
    if (kind === "not-member") return <StateNotice tone="bad" title={t("revokedTitle")} body={t("revokedBody")} />;
    if (kind === "denied") return <StateNotice tone="bad" title={t("deniedTitle")} body={t("deniedBody")} />;
    if (kind === "unreadable") return <StateNotice tone="bad" title={t("unreadableTitle")} body={t("unreadableBody")} />;
    // Everything else (not found, rate limited, unavailable, unknown): Try again only
    // when asking again can help.
    if (!retryable) return <StateNotice tone="bad" title={t("errorTitle")} body={t("errorFinalBody")} />;
    return (
      <StateNotice
        tone="bad"
        title={t("errorTitle")}
        body={t("errorBody")}
        action={
          <Button onClick={() => void refetch()} small>
            {common("retry")}
          </Button>
        }
      />
    );
  }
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
          <DeviceRow key={d.id} device={d} reasonId={reasonId} />
        ))}
      </ul>
      {data.skipped > 0 && (
        <div className="small sub" role="note">
          {t(data.skipped === 1 ? "skippedOne" : "skippedMany", { count: data.skipped })}
        </div>
      )}
    </>
  );
}
