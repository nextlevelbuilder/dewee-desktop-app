import { logoUrl, mascotUrl, StateNotice } from "@dewee/ui";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { startDemo } from "../../features/start/demo-registry";
import { lockedServer, presetServer } from "../../features/start/managed-server";
import { SampleBadge } from "../../features/start/page-header";
import { useSignInSession } from "../../features/start/sign-in-adapter";
import { resolveServer, type ServerChoice } from "../../features/start/sign-in-flow";
import { useSignIn } from "../../features/start/use-sign-in";
import { safeReturnPath } from "../../features/work/return-path";
import { useRuntime, useT } from "../../runtime";
import { ManagedPolicyNotice, RestoreSkippedNote } from "./managed-notice";
import { loginMessages } from "./messages";
import { ServerPanel } from "./server-panel";
import { useNoticeText } from "./sign-in-text";
import { AccountsCard, HandoffCard, HelpCard } from "./status-panel";

/** How the last session ended, when the person should know (a pending local deletion, a safety sign-out). */
function SignedOutNote() {
  const t = useT(loginMessages);
  const { session } = useSignInSession();
  const noticeText = useNoticeText();
  if (session.status !== "signed-out" || !session.notice) return null;
  return <StateNotice title={t("noticeTitle")} body={noticeText(session.notice)} />;
}

/** Sign in (design board 01). */
export default function LoginScreen() {
  const t = useT(loginMessages);
  const { demo, managedServer } = useRuntime();
  const signIn = useSignIn();
  const navigate = useNavigate();
  const location = useLocation();
  const noticeBodyId = useId();
  // The organization's preset is selected first; a locked one is the only choice.
  const preset = presetServer(managedServer);
  const locked = lockedServer(managedServer);
  const [kind, setKind] = useState<ServerChoice["kind"]>(
    preset ? (preset.cloud ? "cloud" : "self-hosted") : demo ? "self-hosted" : "cloud",
  );
  const [address, setAddress] = useState(preset && !preset.cloud ? preset.host : "");
  const noticeRef = useRef<HTMLDivElement>(null);
  // A host that signs in only to its own server names it; Dewee Cloud is then that server.
  const own = signIn.ownServer;
  const target =
    own && kind === "cloud"
      ? { ok: true as const, origin: own.origin, host: own.host }
      : resolveServer(kind === "cloud" ? { kind } : { kind, address });
  const { status, account, reset } = signIn;

  // Demo builds prefill a sample self-hosted address; stable bundles never contain it.
  useEffect(() => {
    if (!demo) return;
    let cancelled = false;
    void startDemo().then((d) => {
      if (!cancelled) setAddress((current) => current || d.sampleServer);
    });
    return () => {
      cancelled = true;
    };
  }, [demo]);

  // The adapter already reports the new session (the session observer resets the
  // previous account's state and shows the new identity); this only leaves sign-in,
  // back to the page that sent the user here when that is a safe in-app path. The
  // destination route checks availability and authority again as it renders.
  // Sign-in never returns to sign-in.
  const rawFrom = (location.state as { from?: unknown } | null)?.from;
  const from = typeof rawFrom === "string" ? safeReturnPath(rawFrom) : null;
  const returnTo = from && from.split(/[?#]/)[0] !== "/login" ? from : "/";
  useEffect(() => {
    if (status === "done" && account) navigate(returnTo, { replace: true });
  }, [status, account, navigate, returnTo]);

  const changeServer = (next: () => void) => {
    next();
    reset();
  };

  return (
    <div className="st-bare">
      <span className="drum-face strong" aria-hidden="true" style={{ width: 1100, left: -420, top: -200 }} />
      <main className="st-bare-left st-bare-top">
        <div className="row" style={{ gap: 14 }}>
          <Link className="brand" to="/" aria-label={t("brandHome")}>
            <img src={logoUrl} alt="" style={{ width: 40, height: 34 }} />
            <b style={{ fontSize: 28 }}>dewee</b>
          </Link>
          <SampleBadge />
          <span className="grow" />
          <img className="mascot" src={mascotUrl} alt="" aria-hidden="true" style={{ width: 84 }} />
        </div>
        <h1 className="h1 st-hero">
          {t("title")} <span className="em">{t("titleEm")}</span>
        </h1>
        <p className="sub" style={{ margin: 0, fontSize: 16, maxWidth: "46ch" }}>
          {t(signIn.ownServerOnly ? "leadOwnServer" : "lead")}
        </p>
        <SignedOutNote />
        <RestoreSkippedNote />
        {managedServer?.state === "invalid" ? (
          // No server is allowed until the administrator fixes the policy, so nothing to choose.
          <ManagedPolicyNotice />
        ) : (
          <ServerPanel
            kind={kind}
            address={address}
            host={target.ok ? target.host : null}
            locked={locked}
            signIn={signIn}
            onKind={(k) => changeServer(() => setKind(k))}
            onAddress={(a) => changeServer(() => setAddress(a))}
            onUnavailable={() => {
              noticeRef.current?.focus();
            }}
            noticeBodyId={noticeBodyId}
          />
        )}
      </main>
      <aside className="st-bare-right st-tinted">
        <div className="col" style={{ width: "100%", maxWidth: 440, gap: 14 }}>
          {managedServer?.state !== "invalid" && (
            // Nothing to hand off while the policy allows no server.
            <HandoffCard
              signIn={signIn}
              host={target.ok ? target.host : null}
              origin={target.ok ? target.origin : null}
              noticeRef={noticeRef}
              noticeBodyId={noticeBodyId}
            />
          )}
          <AccountsCard signIn={signIn} />
          <HelpCard />
        </div>
      </aside>
    </div>
  );
}
