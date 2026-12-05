import { Chip, StateNotice } from "@dewee/ui";
import { useEffect } from "react";
import { lockedServer, type ManagedServer, presetServer } from "../../features/start/managed-server";
import { useSignInSession } from "../../features/start/sign-in-adapter";
import { useRuntime, useT } from "../../runtime";
import { loginMessages } from "./messages";

const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/**
 * The policies whose skipped restore the person has moved past: a session existed in this
 * run, so the start-up notice no longer describes what happened.
 */
const settled = new WeakSet<ManagedServer>();

/** The organization's policy cannot be used: no server is allowed, and the administrator is told why. */
export function ManagedPolicyNotice() {
  const t = useT(loginMessages);
  const { managedServer } = useRuntime();
  if (managedServer?.state !== "invalid") return null;
  return (
    <div className="card pad col" style={{ gap: 8 }} role="alert">
      <div className="row wrap">
        <Chip tone="bad">{t("presetLabel")}</Chip>
        <b className="grow">{t("policyInvalidTitle")}</b>
      </div>
      <div className="s13">{t("policyInvalidBody")}</div>
      <div className="small muted">
        {t("policyInvalidAdmin", { reason: managedServer.problems.join("; "), source: managedServer.source })}
        {managedServer.log && <> {t("policyInvalidLog", { log: managedServer.log })}</>}
      </div>
    </div>
  );
}

/** At start, the stored account's server was not allowed, so the person starts here. */
export function RestoreSkippedNote() {
  const t = useT(loginMessages);
  const { managedServer } = useRuntime();
  const { session } = useSignInSession();
  const signedIn = session.status === "signed-in";
  useEffect(() => {
    if (signedIn && managedServer) settled.add(managedServer);
  }, [signedIn, managedServer]);
  if (!managedServer?.restoreSkipped || signedIn || settled.has(managedServer)) return null;
  const host = hostOf(managedServer.restoreSkipped);
  const allowed = lockedServer(managedServer);
  const body =
    managedServer.state === "invalid" || !allowed
      ? t("restoredElsewhereNone", { host })
      : t("restoredElsewhere", { host, allowed: allowed.host });
  return <StateNotice title={t("restoredTitle")} body={body} />;
}

/** The preset server, above the server choice: locked, or preselected and changeable. */
export function PresetNote({ describedId }: { describedId: string }) {
  const t = useT(loginMessages);
  const { managedServer } = useRuntime();
  const preset = presetServer(managedServer);
  if (!preset) return null;
  const locked = lockedServer(managedServer) !== null;
  return (
    <div className="card pad col s13" style={{ gap: 6, alignItems: "flex-start" }}>
      <Chip tone="neutral">{t("presetLabel")}</Chip>
      <span id={describedId}>{locked ? t("presetLocked") : `${t("presetLead", { host: preset.host })} ${t("presetHint")}`}</span>
      {managedServer?.pinNotEnforced && <span className="small muted">{t("presetPinNotEnforced")}</span>}
    </div>
  );
}
