import { formatDate } from "@dewee/core";
import { mascotUrl, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Link, Navigate } from "react-router";
import { startDemo } from "../../features/start/demo-registry";
import { SampleBadge } from "../../features/start/page-header";
import { useSignInSession } from "../../features/start/sign-in-adapter";
import { useLocale, useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import type { CardLoad } from "./home-card";
import { AcceptedCard, AgentsCard, NeedsYouCard, RoomsCard, SuggestedCard, TodayCard } from "./home-cards";
import { dayPart } from "./home-format";
import { homeMessages } from "./messages";

/**
 * Home summary. No client method serves it yet, so only the demo runtime has data;
 * demo content arrives through the start demo registry, never in stable bundles.
 */
function useHomeSummary() {
  const { demo } = useRuntime();
  return useQuery({
    queryKey: ["start", "home-summary"],
    enabled: demo,
    queryFn: async () => (await startDemo()).home(),
  });
}

/** Home · today (design board 03). */
export default function HomeScreen() {
  const t = useT(homeMessages);
  const locale = useLocale();
  const { demo } = useRuntime();
  const { session } = useSignInSession();
  const user = useSession((s) => s.user);
  const setSession = useSession((s) => s.setSession);
  const summary = useHomeSummary();
  const account = session.status === "signed-in" ? session.account : null;

  // A session the adapter restored (for example after a reload) fills in the display identity.
  useEffect(() => {
    if (account && !user) setSession(account.user, account.workspace);
  }, [account, user, setSession]);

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
  const load: CardLoad =
    summary.status === "pending"
      ? { status: "pending" }
      : summary.status === "error"
        ? { status: "error", retry: () => void summary.refetch() }
        : { status: "success" };
  const count = summary.data?.needsYou.length;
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
        ) : (
          <StateNotice
            title={t("unavailableTitle")}
            body={t("unavailableBody")}
            action={
              <Link className="btn" to="/chat">
                {t("openChat")}
              </Link>
            }
          />
        )}
      </div>
    </main>
  );
}
