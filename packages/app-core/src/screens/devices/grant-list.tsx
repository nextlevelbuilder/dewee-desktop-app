import { formatDayMonth, formatRelativeTime, formatTime, type Locale, type Vars } from "@dewee/core";
import { Chip, Dialog, Skeleton, StateNotice } from "@dewee/ui";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import type { DeviceView } from "../../features/sharing/devices";
import { canRevoke, type Grant, type GrantGroup, groupGrants } from "../../features/sharing/grants";
import { ReasonButton } from "../../features/sharing/parts";
import { useDeviceGrants, useRevokeGrant } from "../../features/sharing/use-grants";
import { useCertificateCopy } from "../../features/start/use-certificate-warning";
import { safeReturnPath } from "../../features/work/return-path";
import { useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction, useRetryInPlace } from "../../shared/retry-action";
import { grantMessages } from "./grant-messages";
import { devicesMessages } from "./messages";
import { RevokeFlow, type RevokeWords } from "./revoke-flow";

type Key = keyof typeof grantMessages.en;
type T = (key: Key, vars?: Vars) => string;

/** The Devices heading, where focus goes when the button that opened a removal is gone. */
export const DEVICES_HEADING_ID = "devices-heading";

/** The DOM id of a device's group heading, so the device row's Grants button can move focus there. */
export const grantGroupId = (deviceId: string) => `device-grants-${encodeURIComponent(deviceId)}`;

/** The Grants heading, where focus goes when a revoked grant took its button and its device's group with it. */
const GRANTS_HEADING_ID = "device-grants-heading";

/** The served action names this client can name, looked up as own keys only (never indexed with a raw server string). */
const ACTION_KEYS: Readonly<Record<string, Key>> = {
  "displays.list": "action.displays.list",
  "screen.capture": "action.screen.capture",
  "apps.list": "action.apps.list",
  "windows.list": "action.windows.list",
  "observe.wait": "action.observe.wait",
  "clipboard.read": "action.clipboard.read",
  "pointer.move": "action.pointer.move",
  "pointer.click": "action.pointer.click",
  "pointer.drag": "action.pointer.drag",
  "pointer.scroll": "action.pointer.scroll",
  "keyboard.type": "action.keyboard.type",
  "keyboard.key": "action.keyboard.key",
  "apps.open": "action.apps.open",
  "apps.focus": "action.apps.focus",
  "windows.focus": "action.windows.focus",
  "clipboard.write": "action.clipboard.write",
  "files.list": "action.files.list",
  "files.read": "action.files.read",
  "files.write": "action.files.write",
  "elements.find": "action.elements.find",
  "elements.read": "action.elements.read",
  "elements.press": "action.elements.press",
  "elements.set_value": "action.elements.set_value",
  "elements.capture": "action.elements.capture",
};

const SHOWN_AGENTS = 3;

function when(date: Date, locale: Locale): string {
  return `${formatDayMonth(date)} ${formatTime(date, locale)}`;
}

/** Who holds the grant: every agent of a browser grant (the first few, then a count), or the desktop grant's agent. */
export function agentsLabel(grant: Grant, t: T): string {
  if (grant.kind === "desktop") return grant.agent.name || t("formerAgent");
  if (grant.kind !== "browser") return "";
  // The server sends an empty name for an agent that no longer exists.
  const names = grant.agents.map((a) => a.name || t("formerAgent"));
  if (names.length <= SHOWN_AGENTS) return names.join(", ");
  return t("agentsMore", { names: names.slice(0, SHOWN_AGENTS).join(", "), count: names.length - SHOWN_AGENTS });
}

/**
 * The scope of a clipboard grant, which the server sends as a whole-desktop grant whose only
 * actions are the clipboard's; null for any other grant. A grant that lists something else
 * beside the clipboard keeps the wider desktop words, so its reach is never understated.
 */
function clipboardScope(actions: readonly string[]): Key | null {
  if (!actions.length || !actions.every((a) => a === "clipboard.read" || a === "clipboard.write")) return null;
  if (!actions.includes("clipboard.write")) return "clipboardRead";
  return actions.includes("clipboard.read") ? "clipboardReadWrite" : "clipboardWrite";
}

/**
 * The grant's scope in the person's language, composed from the structured fields. The
 * server's English `scope_summary` is used only for a kind this client does not know, and
 * only in English; other languages get a localised "can't describe" line instead.
 */
export function scopeLine(grant: Grant, t: T, locale: Locale): string {
  if (grant.kind === "browser") {
    const access = t(grant.access === "control" ? "accessControl" : "accessRead");
    const main = grant.sites.length ? t("browserScope", { access, sites: grant.sites.join(", ") }) : t("browserScopeNoSites", { access });
    return grant.tabOnly ? `${main} · ${t("tabOnly")}` : main;
  }
  if (grant.kind === "desktop") {
    // A folder grant is about files only, so the pointer and keyboard words never apply to it.
    if (grant.resource.kind === "folder") return t(grant.access === "control" ? "folderControl" : "folderObserve");
    const clipboard = clipboardScope(grant.actions);
    if (clipboard) return t(clipboard);
    const access = t(grant.access === "control" ? "accessDesktopControl" : "accessObserve");
    const resource =
      grant.resource.kind === "desktop"
        ? t("resourceDesktop")
        : grant.resource.kind === "app"
          ? t("resourceApp", { app: grant.resource.app })
          : t("resourceOther");
    const presence = t(grant.presence === "background" ? "presenceBackground" : "presenceForeground");
    return t("desktopScope", { access, resource, presence });
  }
  return locale === "en" && grant.scopeSummary ? grant.scopeSummary : t("otherScope");
}

/** The desktop grant's allowed actions, by name where this client knows them, else counted. */
export function actionsLine(actions: readonly string[], t: T): string | null {
  if (!actions.length) return null;
  const named = [...new Set(actions)].flatMap((a) => (Object.hasOwn(ACTION_KEYS, a) ? [t(ACTION_KEYS[a] as Key)] : []));
  const unnamed = new Set(actions).size - named.length;
  const list = named.join(", ");
  if (!named.length) return t("actions", { list: t(unnamed === 1 ? "actionsOnlyMoreOne" : "actionsOnlyMore", { count: unnamed }) });
  return t("actions", { list: unnamed ? t("actionsMore", { list, count: unnamed }) : list });
}

const STATE: Record<NonNullable<Grant["state"]> | "unknown", { key: Key; tone: "ok" | "neutral" | "warn" }> = {
  active: { key: "stateActive", tone: "ok" },
  expired: { key: "stateExpired", tone: "neutral" },
  revoked: { key: "stateRevoked", tone: "neutral" },
  unknown: { key: "stateUnknown", tone: "warn" },
};

const KIND: Record<Grant["kind"], Key> = { browser: "kindBrowser", desktop: "kindDesktop", other: "kindOther" };

function expiryLine(grant: Grant, t: T, locale: Locale): string | null {
  if (!grant.expiresAt) return null;
  if (grant.state !== "active") return t("validUntil", { when: when(grant.expiresAt, locale) });
  if (grant.expiresAt.getTime() <= Date.now()) return t("expiredAgo", { when: formatRelativeTime(grant.expiresAt, new Date(), locale) });
  return t("expires", { when: when(grant.expiresAt, locale) });
}

function GrantRow({ grant, device, onRevoke }: { grant: Grant; device: string; onRevoke: (grant: Grant) => void }) {
  const t = useT(grantMessages);
  const locale = useLocale();
  const reasonId = useId();
  const state = STATE[grant.state ?? "unknown"];
  const agents = agentsLabel(grant, t);
  const actions = grant.kind === "desktop" ? actionsLine(grant.actions, t) : null;
  const expiry = expiryLine(grant, t, locale);
  const revocable = canRevoke(grant);
  return (
    <li className="card pad row wrap" style={{ alignItems: "flex-start" }}>
      <div className="grow col" style={{ minWidth: 220, gap: 4 }}>
        <div className="row wrap">
          <Chip tone="neutral">{t(KIND[grant.kind])}</Chip>
          <Chip tone={state.tone}>{t(state.key)}</Chip>
          {agents && <b>{agents}</b>}
        </div>
        <div className="s13">{scopeLine(grant, t, locale)}</div>
        {actions && <div className="small sub">{actions}</div>}
        {expiry && <div className="small muted">{expiry}</div>}
      </div>
      <div className="col" style={{ alignItems: "flex-end", gap: 4 }}>
        <ReasonButton
          small
          variant="danger"
          off={!revocable}
          reasonId={reasonId}
          aria-label={t("revokeFor", { agents: agents || t(KIND[grant.kind]), device })}
          onClick={() => onRevoke(grant)}
        >
          {t("revoke")}
        </ReasonButton>
        {!revocable && (
          <span id={reasonId} className="small muted">
            {t(grant.kind === "other" ? "otherKind" : "notActive")}
          </span>
        )}
      </div>
    </li>
  );
}

function GroupSection({ group, onRevoke }: { group: GrantGroup; onRevoke: (grant: Grant, device: string) => void }) {
  const t = useT(grantMessages);
  const name = group.name ?? t("unknownDevice");
  return (
    <section className="col" style={{ gap: 8 }} aria-labelledby={grantGroupId(group.deviceId)}>
      <h3 id={grantGroupId(group.deviceId)} className="h3" tabIndex={-1} style={{ margin: 0 }}>
        {name}
      </h3>
      <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {group.grants.map((g) => (
          <GrantRow key={g.id} grant={g} device={name} onRevoke={(grant) => onRevoke(grant, name)} />
        ))}
      </ul>
    </section>
  );
}

/**
 * The grants section of the Devices screen, grouped per enrolled device. The revoke dialog
 * sits outside the list's states, so a re-read that fails while it is open never closes it.
 * `hidden` leaves the section out (the device list above is not on screen) but keeps an open
 * dialog and its answer.
 */
export function GrantList({ devices, hidden }: { devices: readonly DeviceView[]; hidden: boolean }) {
  const t = useT(grantMessages);
  const td = useT(devicesMessages);
  const grants = useDeviceGrants(true);
  const [revoking, setRevoking] = useState<{ grant: Grant; device: string } | null>(null);
  // Stable, so the dialog keeps focus while it is open.
  const close = useRef(() => setRevoking(null)).current;
  // The device whose revoke dialog was last open, kept until that dialog has closed.
  const openedFor = useRef<string | null>(null);
  const deviceId = revoking?.grant.deviceId ?? null;
  // The dialog returns focus to its opener; a revoked grant's button is gone, so its device's heading
  // takes it, or the Grants heading when that was the device's last grant.
  useEffect(() => {
    const was = openedFor.current;
    openedFor.current = deviceId;
    if (was === null || deviceId !== null || document.activeElement !== document.body) return;
    const ids = [grantGroupId(was), GRANTS_HEADING_ID, DEVICES_HEADING_ID];
    ids
      .map((id) => document.getElementById(id))
      .find(Boolean)
      ?.focus();
  }, [deviceId]);
  if (!grants.enabled) return null;
  const current = revoking && grants.data?.grants.find((g) => g.id === revoking.grant.id);
  return (
    <>
      {!hidden && (
        <>
          <h2 id={GRANTS_HEADING_ID} className="divider eyebrow" tabIndex={-1} style={{ margin: 0 }}>
            {td("grants")}
          </h2>
          <GrantListBody grants={grants} devices={devices} onRevoke={(grant, device) => setRevoking({ grant, device })} />
        </>
      )}
      <Dialog open={revoking !== null} onClose={close} title={t("dialogTitle")}>
        {revoking && <GrantRevoke key={revoking.grant.id} grant={current ?? revoking.grant} device={revoking.device} onClose={close} />}
      </Dialog>
    </>
  );
}

function GrantListBody({
  grants,
  devices,
  onRevoke,
}: {
  grants: ReturnType<typeof useDeviceGrants>;
  devices: readonly DeviceView[];
  onRevoke: (grant: Grant, device: string) => void;
}) {
  const t = useT(grantMessages);
  const certificate = useCertificateCopy();
  const td = useT(devicesMessages);
  const location = useLocation();
  const { data, queryKey, error, isError, isFetching, errorUpdateCount, refetch } = grants;
  const shown = useRetryInPlace({ queryKey, error, isError, isFetching, errorUpdateCount, refetch });
  const failure = useReadFailure(shown.error);
  if (shown.failed) {
    const { kind, retryable, noAnswer } = failure;
    if (kind === "signed-out") {
      const from = safeReturnPath(`${location.pathname}${location.search}${location.hash}`);
      return (
        <StateNotice
          title={td("expiredTitle")}
          body={t("expiredBody")}
          action={
            <Link className="btn-p btn-sm" to="/login" state={from ? { from } : undefined}>
              {td("signInAgain")}
            </Link>
          }
        />
      );
    }
    if (kind === "not-member") return <StateNotice tone="bad" title={td("revokedTitle")} body={td("revokedBody")} />;
    if (kind === "denied") return <StateNotice tone="bad" title={t("deniedTitle")} body={t("deniedBody")} />;
    if (kind === "unreadable") return <StateNotice tone="bad" title={t("unreadableTitle")} body={t("unreadableBody")} />;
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
        <Skeleton lines={2} />
      </div>
    );
  const groups = groupGrants(data.grants, devices, grants.desktop);
  const skipped = data.skipped - (grants.desktop ? 0 : data.skippedDesktop);
  return (
    <>
      {groups.length === 0 ? (
        <StateNotice title={t("emptyTitle")} body={t("emptyBody")} />
      ) : (
        groups.map((g) => <GroupSection key={g.deviceId} group={g} onRevoke={onRevoke} />)
      )}
      {skipped > 0 && (
        <div className="small sub" role="note">
          {t(skipped === 1 ? "skippedOne" : "skippedMany", { count: skipped })}
        </div>
      )}
    </>
  );
}

/** One grant's revoke: names the agents, the device and the scope, then sends it once. */
function GrantRevoke({ grant, device, onClose }: { grant: Grant; device: string; onClose: () => void }) {
  const t = useT(grantMessages);
  const locale = useLocale();
  const revoke = useRevokeGrant();
  // The list as read again after the answer: Try again waits for it, as any re-check does.
  const check = useDeviceGrants(true);
  const reread = check.data?.grants.find((g) => g.id === grant.id);
  const agents = agentsLabel(grant, t) || t(KIND[grant.kind]);
  const words: RevokeWords = {
    title: t("dialogTitle"),
    body: t("dialogBody", { agents, device, scope: scopeLine(grant, t, locale) }),
    note: t("dialogKeeps"),
    keep: t("keep"),
    confirm: t("confirm"),
    pending: t("pending"),
    close: t("close"),
    tryAgain: t("tryAgain"),
    signIn: t("signIn"),
    results: {
      done: [t("doneTitle"), t("doneBody")],
      unknown: [t("unknownTitle"), t("unknownBody")],
      "signed-out": [t("signedOutTitle"), t("signedOutBody")],
      denied: [t("refusedTitle"), t("deniedRevokeBody")],
      gone: [t("refusedTitle"), t("goneBody")],
      busy: [t("refusedTitle"), t("busyBody")],
      final: [t("refusedTitle"), t("finalBody")],
    },
  };
  return (
    <RevokeFlow
      words={words}
      pending={revoke.isPending}
      stillActive={check.fetchStatus === "idle" && !check.isError && reread?.state === "active"}
      onRevoke={(idempotencyKey, callbacks) => revoke.mutate({ grantId: grant.id, idempotencyKey }, callbacks)}
      onClose={onClose}
    />
  );
}
