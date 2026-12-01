import type { Locale, Vars } from "@dewee/core";
import { Button, Chip, Skeleton, StateNotice } from "@dewee/ui";
import { type DeviceView, deviceStatus, knownPermissions } from "../../features/sharing/devices";
import { formatRelative } from "../../features/sharing/format";
import { sharingMessages } from "../../features/sharing/messages";
import { useDevices } from "../../features/sharing/use-devices";
import { useLocale, useT } from "../../runtime";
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
      <Button small disabled aria-label={t("grantsFor", { name: device.name })} aria-describedby={reasonId}>
        {t("grants")}
      </Button>
    </li>
  );
}

export function DeviceList({ reasonId }: { reasonId: string }) {
  const t = useT(devicesMessages);
  const common = useT(sharingMessages);
  const { allowed, enabled, data, isPending, isError, refetch } = useDevices();
  if (!allowed) return <StateNotice title={t("hiddenTitle")} body={t("hiddenBody")} />;
  if (!enabled) return <StateNotice title={t("noSessionTitle")} body={t("noSessionBody")} />;
  if (isPending)
    return (
      <div className="card pad">
        <span className="sr">{t("loading")}</span>
        <Skeleton lines={3} />
      </div>
    );
  if (isError)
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
  if (data.length === 0)
    return (
      <StateNotice
        title={t("emptyTitle")}
        body={t("emptyBody")}
        action={
          <Button variant="primary" small disabled aria-describedby={reasonId}>
            {t("enrol")}
          </Button>
        }
      />
    );
  return (
    <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {data.map((d) => (
        <DeviceRow key={d.id} device={d} reasonId={reasonId} />
      ))}
    </ul>
  );
}
