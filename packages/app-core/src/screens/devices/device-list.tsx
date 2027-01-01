import type { Locale, Vars } from "@dewee/core";
import { Button, Chip, Dialog, Skeleton, StateNotice } from "@dewee/ui";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { backgroundGap, type DeviceView, deviceStatus, knownPermissions } from "../../features/sharing/devices";
import { formatRelative } from "../../features/sharing/format";
import { groupGrants } from "../../features/sharing/grants";
import { ReasonButton } from "../../features/sharing/parts";
import { useDevices, useRevokeDevice } from "../../features/sharing/use-devices";
import { useDeviceGrants } from "../../features/sharing/use-grants";
import { useCertificateCopy } from "../../features/start/use-certificate-warning";
import { safeReturnPath } from "../../features/work/return-path";
import { useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction, useRetryInPlace } from "../../shared/retry-action";
import { DEVICES_HEADING_ID, GrantList, grantGroupId } from "./grant-list";
import { grantMessages } from "./grant-messages";
import { devicesMessages } from "./messages";
import { RevokeFlow, type RevokeWords } from "./revoke-flow";

type T = (key: keyof typeof devicesMessages.en, vars?: Vars) => string;

const PERM_KEYS = { screen: "permScreen", accessibility: "permAccessibility" } as const;

const KIND_KEYS = { browser: "kindBrowser", desktop: "kindDesktop" } as const;
const OS_NAMES = { macos: "macOS", windows: "Windows", linux: "Linux", other: "" } as const;

/** States only what the payload reports; unknown facts are left out of the line. */
function detailLine(d: DeviceView, t: T, locale: Locale): string {
  if (d.desktopControl === false) return t("limitedDetail");
  const enrolled = t(d.kind ? KIND_KEYS[d.kind] : "enrolled");
  if (d.online === false) {
    const parts = [enrolled, d.activeGrants === 0 ? t("noGrants") : null];
    if (d.lastSeenAt) parts.push(t("lastSeen", { when: formatRelative(d.lastSeenAt, new Date(), locale) }));
    return parts.filter(Boolean).join(" · ");
  }
  const perms = knownPermissions(d.permissions).map((p) => t(PERM_KEYS[p]));
  const parts = [perms.length ? t("allowed", { perms: perms.join(" + ") }) : enrolled];
  if (d.brokerVersion) parts.push(t("broker", { version: d.brokerVersion }));
  return parts.join(" · ");
}

/**
 * What the computer says it is doing and what waits there for its person, one sentence each.
 * Only an online computer says so.
 */
function activityLines(d: DeviceView, t: T): { key: string; text: string; needsPerson: boolean }[] {
  if (d.kind !== "desktop" || d.online !== true) return [];
  const lines: { key: string; text: string; needsPerson: boolean }[] = [];
  const add = (key: keyof typeof devicesMessages.en, needsPerson: boolean, count?: number) =>
    lines.push({ key, text: t(key, count === undefined ? undefined : { count }), needsPerson });
  const count = (one: keyof typeof devicesMessages.en, many: keyof typeof devicesMessages.en, n: number, needsPerson: boolean) =>
    add(n === 1 ? one : many, needsPerson, n);
  const { running, queued, approvals, accessRequests } = d.activity ?? {};
  if (d.held) add(d.held === "paused" ? "heldPaused" : "heldStopped", true);
  if (accessRequests) count("accessRequestsOne", "accessRequestsMany", accessRequests, true);
  if (approvals) count("approvalsOne", "approvalsMany", approvals, true);
  if (running) add("workingNow", false);
  if (queued) count("actionsWaitingOne", "actionsWaitingMany", queued, false);
  return lines;
}

function statusLabel(status: NonNullable<ReturnType<typeof deviceStatus>>, t: T): string {
  if (status.kind === "grants") return t(status.count === 1 ? "grantsOne" : "grantsMany", { count: status.count });
  return t(status.kind);
}

/**
 * The device's Grants button moves focus to its group in the grants section below, once
 * that section lists grants for it; until then it stays off with the screen's reason.
 */
function DeviceRow({
  device,
  reasonId,
  hasGrants,
  noGrants,
  onRemove,
}: {
  device: DeviceView;
  reasonId: string;
  hasGrants: boolean;
  /** The grants were read and none is on this device. */
  noGrants: boolean;
  /** undefined: the server does not offer a device's revoke here. */
  onRemove?: () => void;
}) {
  const t = useT(devicesMessages);
  const locale = useLocale();
  const status = deviceStatus(device);
  const noGrantsId = useId();
  const os = device.osLabel ?? OS_NAMES[device.os];
  const gap = backgroundGap(device);
  // Linux has no permission to allow: its desktop session's accessibility service is off or absent.
  const gapMessage = gap === "permissionMissing" && device.os === "linux" ? "permissionMissingLinux" : gap;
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
          {os ? ` · ${os}` : ""}
        </b>
        <div className="small muted">{detailLine(device, t, locale)}</div>
        {activityLines(device, t).map((line) => (
          <div key={line.key} className={line.needsPerson ? "small" : "small muted"}>
            {line.text}
          </div>
        ))}
        {gapMessage && <div className="small muted">{t(`background_${gapMessage}`)}</div>}
        {noGrants && (
          <div id={noGrantsId} className="small muted">
            {t("noGrantsHere")}
          </div>
        )}
      </div>
      {status && <Chip tone={status.tone}>{statusLabel(status, t)}</Chip>}
      <ReasonButton
        small
        off={!hasGrants}
        reasonId={noGrants ? noGrantsId : reasonId}
        aria-label={t("grantsFor", { name: device.name })}
        onClick={showGrants}
      >
        {t("grants")}
      </ReasonButton>
      {onRemove && (
        <Button small variant="danger" aria-label={t("removeFor", { name: device.name })} onClick={onRemove}>
          {t("remove")}
        </Button>
      )}
    </li>
  );
}

/** One device's revoke: names the device, then sends it once. */
function DeviceRemove({
  device,
  check,
  onClose,
}: {
  device: DeviceView;
  /** The device list, read again after the answer: Try again waits for it, as any re-check does. */
  check: ReturnType<typeof useDevices>;
  onClose: () => void;
}) {
  const t = useT(devicesMessages);
  const tg = useT(grantMessages);
  const revoke = useRevokeDevice();
  const words: RevokeWords = {
    title: t("removeTitle"),
    body: t("removeBody", { name: device.name }),
    note: t("removeNote"),
    keep: t("removeKeep"),
    confirm: t("removeConfirm"),
    pending: t("removing"),
    close: tg("close"),
    tryAgain: tg("tryAgain"),
    signIn: t("signInAgain"),
    results: {
      done: [t("removedTitle"), t("removedBody")],
      unknown: [tg("unknownTitle"), t("removeUnknownBody")],
      "signed-out": [t("expiredTitle"), t("removeSignedOutBody")],
      denied: [t("notRemoved"), t("removeDeniedBody")],
      gone: [t("notRemoved"), t("removeGoneBody")],
      busy: [t("notRemoved"), t("removeBusyBody")],
      final: [t("notRemoved"), t("removeFinalBody")],
    },
  };
  return (
    <RevokeFlow
      words={words}
      pending={revoke.isPending}
      stillActive={check.fetchStatus === "idle" && !check.isError && check.data?.devices.some((d) => d.id === device.id) === true}
      onRevoke={(idempotencyKey, callbacks) => revoke.mutate({ deviceId: device.id, idempotencyKey }, callbacks)}
      onClose={onClose}
    />
  );
}

/**
 * The device list and, below it, the grants on those devices. Both revoke dialogs sit outside
 * the list's states, so a re-read that fails or comes back empty while one is open never
 * closes it or loses its answer.
 */
export function DeviceList({ reasonId }: { reasonId: string }) {
  const t = useT(devicesMessages);
  const [removing, setRemoving] = useState<DeviceView | null>(null);
  // No timed re-read under an open dialog: its Try again follows the read its own answer asks for.
  const list = useDevices({ live: removing === null });
  const grants = useDeviceGrants(list.data !== undefined);
  // Stable, so the dialog keeps focus while it is open.
  const close = useRef(() => setRemoving(null)).current;
  const wasOpen = useRef(false);
  const open = removing !== null;
  // The dialog returns focus to its opener; a removed device's button is gone, so the heading takes it.
  useEffect(() => {
    if (wasOpen.current && !open && document.activeElement === document.body) document.getElementById(DEVICES_HEADING_ID)?.focus();
    wasOpen.current = open;
  }, [open]);
  const devices = (list.data?.devices ?? []).map((d) => (d.name ? d : { ...d, name: t("unnamed") }));
  return (
    <>
      <DeviceListBody list={list} grants={grants} devices={devices} reasonId={reasonId} onRemove={setRemoving} />
      {/* No grants section at all while the devices group is not reported. */}
      {grants.enabled && <GrantList devices={devices} hidden={list.isError || devices.length === 0} />}
      <Dialog open={open} onClose={close} title={t("removeTitle")}>
        {removing && <DeviceRemove key={removing.id} device={removing} check={list} onClose={close} />}
      </Dialog>
    </>
  );
}

function DeviceListBody({
  list,
  grants,
  devices,
  reasonId,
  onRemove,
}: {
  list: ReturnType<typeof useDevices>;
  grants: ReturnType<typeof useDeviceGrants>;
  /** The list's devices, each with a name to show. */
  devices: readonly DeviceView[];
  reasonId: string;
  onRemove: (device: DeviceView) => void;
}) {
  const t = useT(devicesMessages);
  const certificate = useCertificateCopy();
  const { allowed, enabled, data, queryKey, error, isError, isFetching, errorUpdateCount, refetch } = list;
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
        body={certificate.body(t(noAnswer ? "errorBody" : "errorAnsweredBody"))}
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
  if (devices.length === 0)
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
      {list.stale && (
        <div className="small muted" role="status">
          {t("staleList")}
        </div>
      )}
      <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {devices.map((d) => (
          <DeviceRow
            key={d.id}
            device={d}
            reasonId={reasonId}
            hasGrants={withGrants.has(d.id)}
            noGrants={grants.enabled && grants.data !== undefined && !withGrants.has(d.id)}
            onRemove={grants.enabled ? () => onRemove(d) : undefined}
          />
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
