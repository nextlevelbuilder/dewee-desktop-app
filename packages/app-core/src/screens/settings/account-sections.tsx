import { Button, Chip, logoUrl, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { SignOutConfirm } from "../../features/conversation/sign-out-confirm";
import { signOutAccount } from "../../features/conversation/verified-key";
import { formatDaysAgo, RELEASE_NOTES_URL } from "../../features/start/build-info";
import { startDemo } from "../../features/start/demo-registry";
import { presetServer } from "../../features/start/managed-server";
import { OffButton } from "../../features/start/off-control";
import { SampleBadge } from "../../features/start/page-header";
import { useSignInSession } from "../../features/start/sign-in-adapter";
import { type UpdaterHost, useUpdateView } from "../../features/updates/host";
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
      <ManagedServerRow />
    </section>
  );
}

/** The server the organization set for this device (desktop only; the host enforces it). */
function ManagedServerRow() {
  const t = useT(settingsMessages);
  const { managedServer } = useRuntime();
  const preset = presetServer(managedServer);
  if (managedServer?.state === "invalid") {
    return (
      <div className="col s13" role="note" style={{ gap: 6, alignItems: "flex-start" }}>
        <Chip tone="bad">{t("managedBy")}</Chip>
        <span>{t("managedInvalid")}</span>
      </div>
    );
  }
  if (!preset || managedServer?.state !== "set") return null;
  return (
    <div className="row wrap s13">
      <span className="grow">
        {t("managedServer", { host: preset.host })}
        <span className="small muted" style={{ display: "block" }}>
          {managedServer.locked ? t("managedLocked") : t("managedChangeable")}
        </span>
        {managedServer.pinNotEnforced && (
          <span className="small muted" style={{ display: "block" }}>
            {t("managedPinNotEnforced")}
          </span>
        )}
      </span>
      <Chip tone="neutral">{t("managedBy")}</Chip>
    </div>
  );
}

/** Version and update status. It never claims a signer or channel this build does not have. */
export function UpdateSection({ version }: { version: string }) {
  const t = useT(settingsMessages);
  const { openExternal, updater } = useRuntime();
  return (
    <section className="card pad row wrap drum-corner" aria-labelledby="settings-update">
      <img src={logoUrl} alt="" style={{ width: 40 }} />
      {updater ? (
        <UpdaterStatus updater={updater} />
      ) : (
        <div className="grow">
          <b id="settings-update">{t("appName", { version })}</b>
          <div className="small muted">{t("updatesNotConfigured")}</div>
        </div>
      )}
      <Button onClick={() => openExternal(RELEASE_NOTES_URL)}>{t("releaseNotes")}</Button>
    </section>
  );
}

const UPDATE_STATUS = {
  idle: "updateIdle",
  checking: "updateChecking",
  "up-to-date": "updateUpToDate",
  downloading: "updateDownloading",
  ready: "updateReady",
} as const;
const UPDATE_FAILED = { check: "updateCheckFailed", download: "updateDownloadFailed", install: "updateInstallFailed" } as const;
const UPDATE_UNAVAILABLE = { "not-configured": "updatesNotConfigured", "manual-install": "updateManual" } as const;

/** The host's update state: Check for updates, and Restart to update once one is ready. */
function UpdaterStatus({ updater }: { updater: UpdaterHost }) {
  const t = useT(settingsMessages);
  const view = useUpdateView(updater);
  const [note, setNote] = useState<"unsent" | "failed" | null>(null);
  const [restarting, setRestarting] = useState(false);
  const status =
    view.phase === "failed"
      ? t(UPDATE_FAILED[view.reason])
      : view.phase === "unavailable"
        ? t(UPDATE_UNAVAILABLE[view.reason])
        : t(UPDATE_STATUS[view.phase], { version: "version" in view ? view.version : "" });
  const restart = () => {
    setNote(null);
    setRestarting(true);
    updater.install().then(
      (outcome) => {
        if (outcome === "unsent-work") {
          setNote("unsent");
          setRestarting(false);
        }
      },
      () => {
        setNote("failed");
        setRestarting(false);
      },
    );
  };
  return (
    <>
      <div className="grow">
        <b id="settings-update">{t("appName", { version: view.currentVersion })}</b>
        <div className="small muted" role="status">
          {status}
        </div>
        {note && <div className="small">{t(note === "unsent" ? "updateUnsent" : "updateInstallFailed")}</div>}
      </div>
      {view.phase === "ready" ? (
        <Button variant="primary" onClick={restart} disabled={restarting}>
          {t(restarting ? "updateRestarting" : "restartToUpdate")}
        </Button>
      ) : (
        view.phase !== "unavailable" && (
          <Button onClick={() => updater.check()} disabled={view.phase === "checking" || view.phase === "downloading"}>
            {t("checkForUpdates")}
          </Button>
        )
      )}
    </>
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
    setConfirming(false);
    setPhase("busy");
    // Signed out on purpose: what this device kept for the account goes with it.
    const ended = await signOutAccount(adapter, session.account);
    // A sign-out that left the same account signed in did not happen: say so.
    if (!ended && mounted.current) setPhase("failed");
  };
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
      <SignOutConfirm account={session.account} open={confirming} onCancel={cancel} onConfirm={() => void signOut()}>
        {t("signOutBody", { workspace: workspace?.name ?? user.name })}
        {simulated && <span style={{ display: "block", marginTop: 6 }}>{t("signOutDemoNote")}</span>}
      </SignOutConfirm>
    </>
  );
}
