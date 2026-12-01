import { Button, Chip, logoUrl, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { useUnsettledCount } from "../../features/conversation/unsettled";
import { announceSignOut } from "../../features/conversation/verified-key";
import { formatDaysAgo, RELEASE_NOTES_URL } from "../../features/start/build-info";
import { ConfirmDialog } from "../../features/start/confirm-dialog";
import { startDemo } from "../../features/start/demo-registry";
import { OffButton } from "../../features/start/off-control";
import { SampleBadge } from "../../features/start/page-header";
import { useSignInSession } from "../../features/start/sign-in-adapter";
import { useLocale, useRuntime, useT } from "../../runtime";
import { settingsMessages } from "./messages";

export function SessionsSection({ version }: { version: string }) {
  const t = useT(settingsMessages);
  const { platform, demo } = useRuntime();
  const locale = useLocale();
  const { session } = useSignInSession();
  const deviceHint = useId();
  // Demo only: a second device from the start demo content; no client method lists sessions yet.
  const other = useQuery({
    queryKey: ["start-demo", "other-device"],
    enabled: demo,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => (await startDemo()).otherDevice,
  }).data;
  return (
    <section className="card pad col" style={{ gap: 10 }} aria-labelledby="settings-sessions">
      <div className="row">
        <b id="settings-sessions">{t("sessions")}</b>
        <SampleBadge />
      </div>
      {session.status === "signed-in" ? (
        <>
          <div className="row wrap s13">
            <span className="grow">{t(platform === "desktop" ? "thisComputer" : "thisBrowser", { version })}</span>
            <Chip tone="ok">{t("current")}</Chip>
          </div>
          {demo && other && (
            <div className="row wrap s13">
              <span className="grow">
                {t("otherDevice", { device: other.name, when: formatDaysAgo(other.daysAgo, locale) })}
                <span id={deviceHint} className="small muted" style={{ display: "block" }}>
                  {t("signOutDeviceHint")}
                </span>
              </span>
              <OffButton small label={t("signOutDevice")} reasonId={deviceHint} />
            </div>
          )}
        </>
      ) : (
        <div className="s13 sub">{t("sessionsSignedOut")}</div>
      )}
    </section>
  );
}

/** Version and update status. It never claims a signer or channel this build does not have. */
export function UpdateSection({ version }: { version: string }) {
  const t = useT(settingsMessages);
  const { openExternal } = useRuntime();
  return (
    <section className="card pad row wrap drum-corner" aria-labelledby="settings-update">
      <img src={logoUrl} alt="" style={{ width: 40 }} />
      <div className="grow">
        <b id="settings-update">{t("appName", { version })}</b>
        <div className="small muted">{t("updatesNotConfigured")}</div>
      </div>
      <Button onClick={() => openExternal(RELEASE_NOTES_URL)}>{t("releaseNotes")}</Button>
    </section>
  );
}

/**
 * Sign out through the sign-in adapter, which owns the session. When the session
 * ends, the app's session observer clears identity and caches and opens `/login`,
 * also when this screen has closed in the meantime.
 */
export function SignOutSection() {
  const t = useT(settingsMessages);
  const { session, adapter, simulated } = useSignInSession();
  const [confirming, setConfirming] = useState(false);
  // Messages whose delivery is not settled live in memory only; signing this account out discards its own.
  const unsettled = useUnsettledCount(session.status === "signed-in" ? session.account : null);
  const [phase, setPhase] = useState<"idle" | "busy" | "failed">("idle");
  const mounted = useRef(true);
  const cancel = useCallback(() => setConfirming(false), []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  if (session.status === "loading") return <Skeleton lines={1} />;
  if (session.status === "signed-out" || !adapter) {
    return (
      <StateNotice
        title={t("signedOutTitle")}
        body={t("sessionsSignedOut")}
        action={
          <Link className="btn-p" to="/login" state={{ from: "/settings" }}>
            {t("signIn")}
          </Link>
        }
      />
    );
  }

  const { user, workspace } = session.account;
  // Leaving Settings does not cancel sign-out; the session observer finishes the job.
  const signOut = async () => {
    const leaving = session.account;
    const accountId = leaving.id;
    setConfirming(false);
    setPhase("busy");
    let ended = false;
    try {
      await adapter.signOut(accountId, new AbortController().signal);
      const after = adapter.getSession();
      ended = after.status === "signed-out" || after.account.id !== accountId;
      // Signed out on purpose: what this device kept for the account goes with it.
      if (ended) announceSignOut(leaving);
    } catch {
      ended = false;
    }
    // A sign-out that left the same account signed in did not happen: say so.
    if (!ended && mounted.current) setPhase("failed");
  };
  const account = workspace ? `${user.name} · ${workspace.name}` : user.name;
  return (
    <>
      <Button variant="danger" style={{ alignSelf: "flex-start" }} disabled={phase === "busy"} onClick={() => setConfirming(true)}>
        {phase === "busy" ? t("signingOut") : t("signOut")}
      </Button>
      {phase === "failed" && (
        <div className="small" role="alert" style={{ color: "var(--danger)" }}>
          {t("signOutFailed")}
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        destructive
        title={t("signOutTitle", { account })}
        body={
          <>
            {t("signOutBody", { workspace: workspace?.name ?? user.name })}
            {simulated && <span style={{ display: "block", marginTop: 6 }}>{t("signOutDemoNote")}</span>}
            {unsettled > 0 && <strong style={{ display: "block", marginTop: 6 }}>{t("signOutUnsettled", { n: unsettled })}</strong>}
          </>
        }
        cancelLabel={t("cancel")}
        confirmLabel={t("confirmSignOut")}
        onCancel={cancel}
        onConfirm={() => void signOut()}
      />
    </>
  );
}
