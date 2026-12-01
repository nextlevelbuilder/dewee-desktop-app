import type { Locale, Vars } from "@dewee/core";
import { Button, Chip, Skeleton, StateNotice } from "@dewee/ui";
import { type DeviceView, deviceStatus } from "../../features/sharing/devices";
import { formatRelative } from "../../features/sharing/format";
import { sharingMessages } from "../../features/sharing/messages";
import { useDevices } from "../../features/sharing/use-devices";
import { useLocale, useT } from "../../runtime";
import { devicesMessages } from "./messages";

type T = (key: keyof typeof devicesMessages.en, vars?: Vars) => string;

const PERM_KEYS = { screen: "permScreen", accessibility: "permAccessibility" } as const;

/** Only known OS permissions are named; unknown keys never reach the primary UI. */
function detailLine(d: DeviceView, t: T, locale: Locale): string {
  if (!d.desktopControl) return t("limitedDetail");
  if (!d.online) {
    const parts = [t("enrolled"), d.activeGrants === 0 ? t("noGrants") : null];
    if (d.lastSeenAt) parts.push(t("lastSeen", { when: formatRelative(d.lastSeenAt, new Date(), locale) }));
    return parts.filter(Boolean).join(" · ");
  }
  const perms = d.permissions.flatMap((p) => (p in PERM_KEYS ? [t(PERM_KEYS[p as keyof typeof PERM_KEYS])] : []));
  const parts = [perms.length ? t("allowed", { perms: perms.join(" + ") }) : t("enrolled")];
  if (d.brokerVersion) parts.push(t("broker", { version: d.brokerVersion }));
  return parts.join(" · ");
}

function DeviceRow({ device, reasonId }: { device: DeviceView; reasonId: string }) {
  const t = useT(devicesMessages);
  const locale = useLocale();
  const status = deviceStatus(device);
  const label =
    status.kind === "grants"
      ? t(status.count === 1 ? "grantsOne" : "grantsMany", { count: status.count })
      : t(status.kind === "offline" ? "offline" : status.kind === "limited" ? "limited" : "online");
  return (
    <li className="card pad row wrap">
      <div className="grow" style={{ minWidth: 220 }}>
        <b>
          {device.name}
          {device.osLabel ? ` · ${device.osLabel}` : ""}
        </b>
        <div className="small muted">{detailLine(device, t, locale)}</div>
      </div>
      <Chip tone={status.tone}>{label}</Chip>
      <Button small disabled aria-label={t("grantsFor", { name: device.name })} aria-describedby={reasonId}>
        {t("grants")}
      </Button>
    </li>
  );
}

export function DeviceList({ reasonId }: { reasonId: string }) {
  const t = useT(devicesMessages);
  const common = useT(sharingMessages);
  const { enabled, data, isPending, isError, refetch } = useDevices();
  if (!enabled) return <StateNotice title={t("hiddenTitle")} body={t("hiddenBody")} />;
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
