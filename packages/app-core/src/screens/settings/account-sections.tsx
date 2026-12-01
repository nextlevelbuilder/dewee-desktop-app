import { Button, Chip, logoUrl, StateNotice } from "@dewee/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { Link, useNavigate } from "react-router";
import { RELEASE_NOTES_URL } from "../../features/start/build-info";
import { ConfirmDialog } from "../../features/start/confirm-dialog";
import { startDemo } from "../../features/start/demo-registry";
import { SampleBadge } from "../../features/start/page-header";
import { useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { settingsMessages } from "./messages";

export function SessionsSection({ version }: { version: string }) {
  const t = useT(settingsMessages);
  const { platform, demo } = useRuntime();
  const user = useSession((s) => s.user);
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
      {user ? (
        <>
          <div className="row wrap s13">
            <span className="grow">{t(platform === "desktop" ? "thisComputer" : "thisBrowser", { version })}</span>
            <Chip tone="ok">{t("current")}</Chip>
          </div>
          {demo && other && (
            <div className="row wrap s13">
              <span className="grow">
                {t("otherDevice", { device: other.name, n: other.daysAgo })}
                <span className="small muted" style={{ display: "block" }}>
                  {t("signOutDeviceHint")}
                </span>
              </span>
              <Button small disabled title={t("signOutDeviceHint")}>
                {t("signOutDevice")}
              </Button>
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

export function SignOutSection() {
  const t = useT(settingsMessages);
  const { demo } = useRuntime();
  const user = useSession((s) => s.user);
  const workspace = useSession((s) => s.workspace);
  const setSession = useSession((s) => s.setSession);
  const setInboxCount = useSession((s) => s.setInboxCount);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const cancel = useCallback(() => setConfirming(false), []);

  if (!user) {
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

  const signOut = () => {
    // Clear identity first so no screen renders the previous account's data, then drop caches.
    setSession(null, null);
    setInboxCount(0);
    queryClient.clear();
    setConfirming(false);
    navigate("/login");
  };
  const account = workspace ? `${user.name} · ${workspace.name}` : user.name;
  return (
    <>
      <Button variant="danger" style={{ alignSelf: "flex-start" }} onClick={() => setConfirming(true)}>
        {t("signOut")}
      </Button>
      <ConfirmDialog
        open={confirming}
        destructive
        title={t("signOutTitle", { account })}
        body={
          <>
            {t("signOutBody", { workspace: workspace?.name ?? user.name })}
            {demo && <span style={{ display: "block", marginTop: 6 }}>{t("signOutDemoNote")}</span>}
          </>
        }
        cancelLabel={t("cancel")}
        confirmLabel={t("confirmSignOut")}
        onCancel={cancel}
        onConfirm={signOut}
      />
    </>
  );
}
