import { Button, Chip, logoUrl, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { discardUnsettled, useUnsettledCount } from "../../features/conversation/unsettled";
import { formatDaysAgo, RELEASE_NOTES_URL } from "../../features/start/build-info";
import { ConfirmDialog } from "../../features/start/confirm-dialog";
import { startDemo } from "../../features/start/demo-registry";
import { OffButton } from "../../features/start/off-control";
import { SampleBadge } from "../../features/start/page-header";
import { useSignInSession } from "../../features/start/sign-in-adapter";
import { useLocale, useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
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

/** Sign out through the sign-in adapter, which owns the session; local state is cleared only after it succeeds. */
export function SignOutSection() {
  const t = useT(settingsMessages);
  const { session, adapter, simulated } = useSignInSession();
  const setSession = useSession((s) => s.setSession);
  const setInboxCount = useSession((s) => s.setInboxCount);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  // Messages whose delivery is not settled live in memory only; sign-out discards them.
  const unsettled = useUnsettledCount();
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
          <Link className="btn-p" to="/login">
            {t("signIn")}
          </Link>
        }
      />
    );
  }

  const { user, workspace } = session.account;
  // Sign-out is not cancelled by leaving Settings: once the adapter finishes, local
  // identity and caches are always cleared; only the UI updates need this screen.
  const signOut = async () => {
    setConfirming(false);
    setPhase("busy");
    try {
      await adapter.signOut(session.account.id, new AbortController().signal);
    } catch {
      if (mounted.current) setPhase("failed");
      return;
    }
    // Clear identity first so no screen renders the previous account's data, then drop caches.
    setSession(null, null);
    // Nothing typed under the signed-out account outlives it (the dialog warned).
    discardUnsettled();
    setInboxCount(0);
    queryClient.clear();
    if (mounted.current) navigate("/login", { replace: true });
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
