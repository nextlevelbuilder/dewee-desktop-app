import { Button, Icon, logoUrl, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { type CreatedWorkspace, type StartDemo, startDemo } from "../../features/start/demo-registry";
import { startMessages } from "../../features/start/messages";
import { OFF_STYLE } from "../../features/start/off-control";
import { SampleBadge } from "../../features/start/page-header";
import { useSignInAdapter } from "../../features/start/sign-in-adapter";
import { useRuntime, useT } from "../../runtime";
import { ReadRetry, useRetryInPlace } from "../../shared/retry-action";
import { useSession } from "../../shell/session";
import { onboardingMessages } from "./messages";
import { checkWorkspaceName, type NameCheck } from "./onboarding-logic";
import { type Mode, WorkspaceStep } from "./workspace-step";

type StepState = "done" | "current" | "pending";

const OPTIONS_KEY = ["start", "onboarding-options"] as const;

function Step({ n, state, children }: { n: number; state: StepState; children: ReactNode }) {
  const t = useT(onboardingMessages);
  const label = state === "done" ? t("stepDone") : state === "current" ? t("stepCurrent") : t("stepPending");
  return (
    <li className="row st-step" aria-current={state === "current" ? "step" : undefined}>
      <span className={`av st-step-mark ${state === "pending" ? "" : state}`} aria-hidden="true">
        {state === "done" ? <Icon name="check" size={16} strokeWidth={2.4} /> : n}
      </span>
      <span className="sr">{label}</span>
      {children}
    </li>
  );
}

/**
 * The Concierge card is sample content. Stable builds fold this condition to false
 * and drop its module from the bundle; a runtime `demo` check alone would not.
 */
const ConciergeCard = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? lazy(() => import("./concierge-card")) : null;

/** Onboarding + Setup Concierge (design board 02). Sample data only; the server owns real setup. */
export default function OnboardingScreen() {
  const t = useT(onboardingMessages);
  const ts = useT(startMessages);
  const { demo } = useRuntime();
  const signInAdapter = useSignInAdapter().adapter;
  const signInNote = useId();
  const navigate = useNavigate();
  const user = useSession((s) => s.user);
  const setSession = useSession((s) => s.setSession);
  const options = useQuery({
    queryKey: OPTIONS_KEY,
    enabled: demo,
    queryFn: async () => (await startDemo()).workspaceOptions(),
  });
  // Try again keeps the notice and its button in place while the retry runs.
  const optionsShown = useRetryInPlace({ ...options, queryKey: OPTIONS_KEY });
  const [mode, setMode] = useState<Mode>("create");
  const [name, setName] = useState("");
  const [region, setRegion] = useState("");
  const [inviteId, setInviteId] = useState<string | null>(null);
  const [nameError, setNameError] = useState<Extract<NameCheck, { ok: false }>["reason"] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [created, setCreated] = useState<CreatedWorkspace | null>(null);
  // One key per form: pressing twice or retrying returns the same workspace.
  const key = useRef(`ws-${Date.now().toString(36)}`);
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => ctrl.current?.abort(), []);

  const opts = options.data;
  const invite = opts?.invites.find((i) => i.id === inviteId) ?? opts?.invites[0] ?? null;
  const chosenRegion = region || opts?.regions[0]?.id || "";

  const submit = async () => {
    if (!opts || busy || !user) return;
    let request: (demo: StartDemo, signal: AbortSignal) => Promise<CreatedWorkspace>;
    if (mode === "create") {
      const check = checkWorkspaceName(name);
      if (!check.ok) return setNameError(check.reason);
      const input = { name: check.name, region: chosenRegion, key: key.current };
      request = (d, signal) => d.createWorkspace(input, signal);
    } else {
      if (!invite) return;
      const input = { inviteId: invite.id, key: `join-${invite.id}` };
      request = (d, signal) => d.joinWorkspace(input, signal);
    }
    setNameError(null);
    setFailed(false);
    setBusy(true);
    const c = new AbortController();
    ctrl.current = c;
    try {
      const workspace = await request(await startDemo(), c.signal);
      if (!c.signal.aborted) setCreated(workspace);
    } catch {
      if (!c.signal.aborted) setFailed(true);
    } finally {
      if (!c.signal.aborted) setBusy(false);
    }
  };

  const open = () => {
    if (!created || !user) return;
    setSession(user, { id: created.id, name: created.name, region: created.region || undefined });
    navigate("/", { replace: true });
  };

  const step2: StepState = !user ? "pending" : created ? "done" : "current";
  return (
    <div className="st-bare">
      <span className="drum-face strong" aria-hidden="true" style={{ width: 980, right: -300, top: -300 }} />
      <main className="st-bare-left" style={{ flex: "1 1 440px", maxWidth: 580, justifyContent: "flex-start", gap: 24 }}>
        <div className="row">
          <Link className="brand" to="/login" aria-label={t("brandHome")}>
            <img src={logoUrl} alt="" />
            <b>dewee</b>
          </Link>
          <SampleBadge />
        </div>
        <div>
          <div className="eyebrow">— {t("eyebrow")}</div>
          <h1 className="h1" style={{ marginTop: 8, fontSize: 44 }}>
            {t("title")} <span className="em">{t("titleEm")}</span>
          </h1>
          {/* The lead describes the guided setup, so it shows only where that flow exists. */}
          {demo && (
            <p className="sub" style={{ margin: "12px 0 0", fontSize: 16, maxWidth: "46ch" }}>
              {t("lead")}
            </p>
          )}
        </div>
        {!demo ? (
          signInAdapter ? (
            // Sign-in exists here; only workspace setup has no client path yet.
            <StateNotice
              title={t("setupUnavailableTitle")}
              body={t("setupUnavailableBody")}
              action={
                <Link className="btn" to="/">
                  {t("goHome")}
                </Link>
              }
            />
          ) : (
            <StateNotice title={ts("signInUnavailableTitle")} body={ts("signInUnavailableBody")} />
          )
        ) : (
          <>
            <ol style={{ listStyle: "none", margin: 0, padding: 0 }} className="col" aria-label={t("stepsLabel")}>
              <Step n={1} state={user ? "done" : "current"}>
                <div className="col" style={{ gap: 4 }}>
                  <b id={signInNote}>{user ? t("signedIn") : t("signInFirst")}</b>
                  {user ? (
                    <div className="s13 muted">{user.name}</div>
                  ) : (
                    <Link className="btn btn-sm" to="/login" state={{ from: "/onboarding" }} style={{ alignSelf: "flex-start" }}>
                      {t("signIn")}
                    </Link>
                  )}
                </div>
              </Step>
              <Step n={2} state={step2}>
                {created ? (
                  <div>
                    <b>{t("createOrJoin")}</b>
                    <div className="s13 muted">
                      {t("created", {
                        workspace: created.name,
                        // Show the region's name, never its id; joined workspaces have none to show.
                        region: opts?.regions.find((r) => r.id === created.region)?.label ?? "—",
                      })}
                    </div>
                  </div>
                ) : opts ? (
                  <WorkspaceStep
                    options={opts}
                    mode={mode}
                    onMode={setMode}
                    name={name}
                    onName={(v) => {
                      setName(v);
                      setNameError(null);
                    }}
                    region={chosenRegion}
                    onRegion={setRegion}
                    inviteId={invite?.id ?? null}
                    onInvite={setInviteId}
                    nameError={nameError}
                    disabled={busy}
                  />
                ) : optionsShown.failed ? (
                  <div className="grow row wrap s13" role="alert">
                    <span className="chip chip-bad">{ts("cardFailed")}</span>
                    <ReadRetry error={optionsShown.error} onRetry={optionsShown.retry} busy={optionsShown.busy} className="btn btn-sm" />
                  </div>
                ) : (
                  <div className="grow">
                    <Skeleton lines={3} />
                  </div>
                )}
              </Step>
              <Step n={3} state={created ? "current" : "pending"}>
                <div>
                  <b className={created ? undefined : "sub"}>{t("finish")}</b>
                  <div className="s13 muted">{t("finishHint")}</div>
                </div>
              </Step>
            </ol>
            <div className="row wrap">
              {created ? (
                <Button variant="primary" style={{ padding: "12px 22px" }} onClick={open}>
                  {t("openDewee")}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  style={{ padding: "12px 22px", ...(user ? {} : OFF_STYLE) }}
                  disabled={busy || !opts}
                  aria-disabled={user ? undefined : true}
                  aria-describedby={user ? undefined : signInNote}
                  onClick={() => void submit()}
                >
                  {mode === "create"
                    ? busy
                      ? t("creating")
                      : t("createWorkspace")
                    : busy
                      ? t("joining")
                      : t("joinWorkspace", { workspace: invite?.workspace ?? "" })}
                </Button>
              )}
              {!created && mode === "create" && <span className="small muted">{t("idempotent")}</span>}
            </div>
            {failed && (
              <div className="small" role="alert" style={{ color: "var(--danger)" }}>
                {mode === "create" ? t("createFailed") : t("joinFailed")}
              </div>
            )}
          </>
        )}
      </main>
      <section className="st-bare-right" style={{ flex: "999 1 560px" }}>
        {demo && ConciergeCard && (
          <Suspense fallback={<Skeleton lines={4} />}>
            <ConciergeCard userName={user?.name ?? ""} workspace={created?.name ?? null} />
          </Suspense>
        )}
      </section>
    </div>
  );
}
