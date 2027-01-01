import { formatDate, type GateReason } from "@dewee/core";
import { mascotUrl, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate } from "react-router";
import { SourceTodayCard } from "../../features/sources/today-card";
import { startDemo } from "../../features/start/demo-registry";
import { SampleBadge } from "../../features/start/page-header";
import { useSignInSession } from "../../features/start/sign-in-adapter";
import { useCertificateWarning } from "../../features/start/use-certificate-warning";
import { SignInAgain } from "../../features/work/parts";
import { useAvailability, useGateReason, useLocale, useRuntime, useT } from "../../runtime";
import { useRetryInPlace } from "../../shared/retry-action";
import { shellMessages } from "../../shell/messages";
import { NoWorkspaceNotice } from "../../shell/no-workspace-notice";
import type { CardLoad } from "./home-card";
import { AcceptedCard, AgentsCard, NeedsYouCard, RoomsCard, SuggestedCard, TodayCard } from "./home-cards";
import { dayPart } from "./home-format";
import { LiveHome, useHomeWork } from "./live-home";
import { homeMessages } from "./messages";

/**
 * The sample Home summary. No client method serves one, so only the demo runtime reads it, through
 * the start demo registry (never in stable bundles); a signed-in Home uses `LiveHome` instead.
 */
const SUMMARY_KEY = ["start", "home-summary"] as const;

function useHomeSummary() {
  const { demo } = useRuntime();
  return useQuery({
    queryKey: SUMMARY_KEY,
    enabled: demo,
    queryFn: async () => (await startDemo()).home(),
  });
}

/**
 * Why approvals and tasks are missing, for each work reason that is not about the app's
 * version. Any other reason they are not on (unsupported, a fixed map) gets a version notice.
 */
const WORK_NOTICE = {
  off: ["workOffTitle", "workOffBody"],
  forbidden: ["workForbiddenTitle", "workForbiddenBody"],
  unreachable: ["workUnreachableTitle", "workUnreachableBody"],
  "no-workspace": ["workNoWorkspaceTitle", "workNoWorkspaceBody"],
  "no-access": ["workNoAccessTitle", "workNoAccessBody"],
  "workspace-inactive": ["workInactiveTitle", "workInactiveBody"],
} as const satisfies Partial<Record<GateReason, readonly [string, string]>>;

function workNotice(reason: GateReason | undefined): (typeof WORK_NOTICE)[keyof typeof WORK_NOTICE] | null {
  return reason !== undefined && reason in WORK_NOTICE ? WORK_NOTICE[reason as keyof typeof WORK_NOTICE] : null;
}

/** Home · today (design board 03). */
export default function HomeScreen() {
  const t = useT(homeMessages);
  const locale = useLocale();
  const { demo, capabilities } = useRuntime();
  const { session } = useSignInSession();
  // The greeting names the adapter's current account; the session observer keeps the shell in step.
  const user = session.status === "signed-in" ? session.account.user : null;
  const summary = useHomeSummary();
  const summaryShown = useRetryInPlace({ ...summary, queryKey: SUMMARY_KEY });
  // Each live card follows its own capability; one that is not on is not read.
  const live = {
    work: useAvailability("approvals") === "live",
    chat: useAvailability("chat") === "live",
    rooms: useAvailability("rooms") === "live",
    usage: useAvailability("usage") === "live",
  };
  const work = useHomeWork(!demo && live.work);
  // While approvals and tasks (the work group) are not on, a notice says why: a sign-in that
  // lacks their scope is told to sign in again, never that the app is out of date.
  const workReason = useGateReason("approvals");
  const usageReason = useGateReason("usage");
  const notice = workNotice(workReason);
  // A refused certificate is not a connection to check.
  const certificate = useCertificateWarning() !== null && workReason === "unreachable";
  const ts = useT(shellMessages);
  const anyLive = live.work || live.chat || live.rooms || live.usage;

  // The sign-in adapter is the authority on the session: signed out means sign in first.
  if (session.status === "signed-out") return <Navigate to="/login" replace />;
  if (session.status === "loading") {
    return (
      <main className="main">
        <div className="st-page">
          <Skeleton lines={4} />
        </div>
      </main>
    );
  }

  const now = new Date();
  const part = dayPart(now.getHours());
  const greeting = user ? t(part, { name: user.name }) : t(`${part}Anon`);
  const load: CardLoad = summaryShown.failed
    ? { status: "error", error: summaryShown.error, busy: summaryShown.busy, retry: summaryShown.retry }
    : summary.status === "pending"
      ? { status: "pending" }
      : { status: "success" };
  const count = demo ? summary.data?.needsYou.length : work.count;
  const countText = count === undefined ? null : count === 0 ? t("countNone") : count === 1 ? t("countOne") : t("countMany", { n: count });
  const props = { data: summary.data, load };

  return (
    <main className="main">
      <div className="st-page">
        <span className="drum-face" aria-hidden="true" style={{ width: 720, right: -260, top: -300 }} />
        <div className="row wrap" style={{ gap: 20, position: "relative" }}>
          <img className="mascot" src={mascotUrl} alt="" aria-hidden="true" style={{ width: 92 }} />
          <div className="grow">
            <div className="row wrap" style={{ gap: 8 }}>
              <div className="eyebrow">— {formatDate(now, locale)}</div>
              <SampleBadge />
            </div>
            <h1 className="h1" style={{ marginTop: 6 }}>
              {greeting}
              {countText && (
                <>
                  {" "}
                  <span className="em">{countText}</span>
                </>
              )}
            </h1>
          </div>
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        {demo ? (
          <div className="st-grid">
            <NeedsYouCard {...props} />
            <AgentsCard {...props} />
            <AcceptedCard {...props} />
            <TodayCard {...props} />
            <RoomsCard {...props} />
            <SuggestedCard {...props} />
          </div>
        ) : live.work ? null : workReason === "pending" ? (
          // Never the app-version notice before the capability read answers.
          <Skeleton lines={2} />
        ) : workReason === "scope-required" ? (
          <StateNotice title={t("scopeTitle")} body={t("scopeBody")} action={<SignInAgain />} />
        ) : notice && workReason === "no-workspace" ? (
          <NoWorkspaceNotice fallback={{ title: t(notice[0]), body: t(notice[1]) }} />
        ) : notice ? (
          <StateNotice
            title={certificate ? ts("capCertificateTitle") : t(notice[0])}
            body={certificate ? ts("capCertificateBody") : t(notice[1])}
            action={
              workReason === "unreachable" && capabilities.refresh ? (
                <button type="button" className="btn" onClick={() => capabilities.refresh?.()}>
                  {t("retry")}
                </button>
              ) : workReason === "no-access" || workReason === "workspace-inactive" ? undefined : (
                <Link className="btn" to="/chat">
                  {t("openChat")}
                </Link>
              )
            }
          />
        ) : (
          <StateNotice
            title={t(anyLive ? "workUnsupportedTitle" : "unavailableTitle")}
            body={t(anyLive ? "workUnsupportedBody" : "unavailableBody")}
            action={
              <Link className="btn" to="/chat">
                {t("openChat")}
              </Link>
            }
          />
        )}
        {!demo && anyLive && <LiveHome sections={live} work={work} />}
        {/* Spend has its own sign-in scope. One Sign in again covers both, so it is offered once. */}
        {!demo && usageReason === "scope-required" && workReason !== "scope-required" && (
          <StateNotice title={t("spendScopeTitle")} body={t("spendScopeBody")} action={<SignInAgain />} />
        )}
        {/* The connected calendar does not depend on the summary: it shows whenever the person has one. */}
        {!demo && <SourceTodayCard />}
      </div>
    </main>
  );
}
