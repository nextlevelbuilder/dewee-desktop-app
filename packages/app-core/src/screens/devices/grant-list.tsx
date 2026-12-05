import { type ConnectionState, formatDayMonth, formatRelativeTime, formatTime, isNoAnswer, type Locale, type Vars } from "@dewee/core";
import { Button, Chip, Dialog, Skeleton, StateNotice } from "@dewee/ui";
import { useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import type { DeviceView } from "../../features/sharing/devices";
import { canRevoke, type Grant, type GrantGroup, groupGrants } from "../../features/sharing/grants";
import { ReasonButton } from "../../features/sharing/parts";
import { newIdempotencyKey, useDeviceGrants, useRevokeGrant } from "../../features/sharing/use-grants";
import { safeReturnPath } from "../../features/work/return-path";
import { useLocale, useRuntime, useT } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction, useRetryInPlace } from "../../shared/retry-action";
import { grantMessages } from "./grant-messages";
import { devicesMessages } from "./messages";

type Key = keyof typeof grantMessages.en;
type T = (key: Key, vars?: Vars) => string;

/** The DOM id of a device's group heading, so the device row's Grants button can move focus there. */
export const grantGroupId = (deviceId: string) => `device-grants-${encodeURIComponent(deviceId)}`;

/** Action names this client can name, looked up as own keys only (never indexed with a raw server string). */
const ACTION_KEYS: Readonly<Record<string, Key>> = {
  "screen.capture": "action.screen.capture",
  "pointer.move": "action.pointer.move",
  "pointer.click": "action.pointer.click",
  "pointer.scroll": "action.pointer.scroll",
  "keyboard.type": "action.keyboard.type",
  "keyboard.key": "action.keyboard.key",
  "window.list": "action.window.list",
  "window.focus": "action.window.focus",
  "app.open": "action.app.open",
};

const SHOWN_AGENTS = 3;

function when(date: Date, locale: Locale): string {
  return `${formatDayMonth(date)} ${formatTime(date, locale)}`;
}

/** Who holds the grant: every agent of a browser grant (the first few, then a count), or the desktop grant's agent. */
export function agentsLabel(grant: Grant, t: T): string {
  if (grant.kind === "desktop") return grant.agent.name;
  if (grant.kind !== "browser") return "";
  const names = grant.agents.map((a) => a.name);
  if (names.length <= SHOWN_AGENTS) return names.join(", ");
  return t("agentsMore", { names: names.slice(0, SHOWN_AGENTS).join(", "), count: names.length - SHOWN_AGENTS });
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
  if (!named.length) return t("actions", { list: t("actionsOnlyMore", { count: unnamed }) });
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
 */
export function GrantList({ devices }: { devices: readonly DeviceView[] }) {
  const t = useT(grantMessages);
  const grants = useDeviceGrants(true);
  const [revoking, setRevoking] = useState<{ grant: Grant; device: string } | null>(null);
  // Stable, so the dialog keeps focus while it is open.
  const close = useRef(() => setRevoking(null)).current;
  if (!grants.enabled) return null;
  const current = revoking && grants.data?.grants.find((g) => g.id === revoking.grant.id);
  return (
    <>
      <GrantListBody grants={grants} devices={devices} onRevoke={(grant, device) => setRevoking({ grant, device })} />
      <Dialog open={revoking !== null} onClose={close} title={t("dialogTitle")}>
        {revoking && <RevokeFlow key={revoking.grant.id} grant={current ?? revoking.grant} device={revoking.device} onClose={close} />}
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
        body={t(noAnswer ? "errorBody" : "errorAnsweredBody")}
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

export type RevokeResult =
  | { kind: "done" }
  | { kind: "unknown" }
  | { kind: "signed-out" }
  | { kind: "denied" }
  | { kind: "gone" }
  | { kind: "busy" }
  | { kind: "final" };

/**
 * What a failed revoke means, by the rules every lane shares for side effects
 * (`classifyEffect`, as the work lane's `sideEffectOutcome`). Only a definite refusal is
 * "not revoked"; no answer, a server failure, an unflagged unavailable and any code this
 * client does not know are an unknown outcome, reconciled by reading the list again.
 * `connection` is the transport's state when the failure is handled.
 */
export function revokeFailure(err: unknown, connection: ConnectionState): RevokeResult {
  const c = classifyEffect(err, connection);
  // Held by this client before anything was sent: nothing happened on the server.
  if (c.held) return { kind: "busy" };
  if (isNoAnswer(err) || c.mayHaveRun) return { kind: "unknown" };
  switch (c.kind) {
    case "signed-out":
      return { kind: "signed-out" };
    case "denied":
    case "not-member":
      return { kind: "denied" };
    case "not-found":
      return { kind: "gone" };
    case "invalid":
    case "unsupported":
      return { kind: "final" };
    case "unavailable":
    case "rate-limited":
      // Only the server's own flag says the revoke was not made; the kind's default is a guess.
      return c.serverRetryable ? { kind: "busy" } : { kind: "unknown" };
    case "unknown":
      return { kind: "unknown" };
  }
}

/**
 * One revoke action, from confirmation to answer. The idempotency key is made when the
 * person confirms, kept for this action's Try again, and dropped with the dialog, so a
 * new action always sends a new key. Never optimistic: the row changes only when the
 * list is read again.
 */
function RevokeFlow({ grant, device, onClose }: { grant: Grant; device: string; onClose: () => void }) {
  const t = useT(grantMessages);
  const locale = useLocale();
  const { transport } = useRuntime();
  const location = useLocation();
  const revoke = useRevokeGrant();
  // The list as read again after the answer: Try again waits for it, as any re-check does.
  const check = useDeviceGrants(true);
  const key = useRef<string | null>(null);
  const [result, setResult] = useState<RevokeResult | null>(null);
  const send = () => {
    if (revoke.isPending) return;
    key.current ??= newIdempotencyKey();
    setResult(null);
    revoke.mutate(
      { grantId: grant.id, idempotencyKey: key.current },
      {
        onSuccess: (answer) => setResult({ kind: answer === "revoked" ? "done" : "unknown" }),
        onError: (err) => setResult(revokeFailure(err, transport.state())),
      },
    );
  };
  const agents = agentsLabel(grant, t) || t(KIND[grant.kind]);
  if (revoke.isPending)
    return (
      <div className="col" style={{ gap: 14, padding: 20 }}>
        <h2 className="h2" style={{ margin: 0 }}>
          {t("dialogTitle")}
        </h2>
        <div role="status" aria-busy="true">
          <Chip tone="warn">{t("pending")}</Chip>
        </div>
      </div>
    );
  if (result) {
    // Try again (with the same key) only where it can help, and only once the list was read
    // again without error and still shows this grant active.
    const reread = check.data?.grants.find((g) => g.id === grant.id);
    const reconciled = check.fetchStatus === "idle" && !check.isError && reread?.state === "active";
    const again = (result.kind === "busy" || result.kind === "unknown") && reconciled;
    const from = safeReturnPath(`${location.pathname}${location.search}${location.hash}`);
    const [title, body, tone] = RESULT_WORDS[result.kind];
    return (
      <div className="col" style={{ gap: 14, padding: 20 }}>
        <h2 className="h2" style={{ margin: 0 }}>
          {t("dialogTitle")}
        </h2>
        <div role={tone === "bad" ? "alert" : "status"} className="col" style={{ gap: 8 }}>
          <span>
            <Chip tone={tone}>{t(title)}</Chip>
          </span>
          <p className="s13" style={{ margin: 0 }}>
            {t(body)}
          </p>
        </div>
        <div className="row wrap">
          <Button onClick={onClose}>{t("close")}</Button>
          {again && (
            <Button variant="danger" onClick={send}>
              {t("tryAgain")}
            </Button>
          )}
          {result.kind === "signed-out" && (
            <Link className="btn-p" to="/login" state={from ? { from } : undefined}>
              {t("signIn")}
            </Link>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="col" style={{ gap: 14, padding: 20 }}>
      <h2 className="h2" style={{ margin: 0 }}>
        {t("dialogTitle")}
      </h2>
      <p className="s13" style={{ margin: 0 }}>
        {t("dialogBody", { agents, device, scope: scopeLine(grant, t, locale) })}
      </p>
      <p className="s13 sub" style={{ margin: 0 }}>
        {t("dialogKeeps")}
      </p>
      <div className="row wrap">
        <Button onClick={onClose}>{t("keep")}</Button>
        <Button variant="danger" onClick={send}>
          {t("confirm")}
        </Button>
      </div>
    </div>
  );
}

const RESULT_WORDS: Record<RevokeResult["kind"], [Key, Key, "ok" | "warn" | "bad"]> = {
  done: ["doneTitle", "doneBody", "ok"],
  unknown: ["unknownTitle", "unknownBody", "warn"],
  "signed-out": ["signedOutTitle", "signedOutBody", "warn"],
  denied: ["refusedTitle", "deniedRevokeBody", "bad"],
  gone: ["refusedTitle", "goneBody", "bad"],
  busy: ["refusedTitle", "busyBody", "bad"],
  final: ["refusedTitle", "finalBody", "bad"],
};
