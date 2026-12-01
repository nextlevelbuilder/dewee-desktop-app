import { formatDate } from "@dewee/core";
import { mascotUrl, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate } from "react-router";
import { SampleBadge } from "../../features/start/page-header";
import { useConnectionState, useLocale, useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import type { CardLoad } from "./home-card";
import { AcceptedCard, AgentsCard, NeedsYouCard, RoomsCard, SuggestedCard, TodayCard } from "./home-cards";
import { dayPart } from "./home-format";
import { homeMessages } from "./messages";

/**
 * Home summary. No client method serves it yet, so only the demo runtime has data;
 * sample data is loaded lazily so stable builds never execute it.
 */
function useHomeSummary() {
  const { demo } = useRuntime();
  return useQuery({
    queryKey: ["start", "home-summary"],
    enabled: demo,
    queryFn: async () => {
      const { DEMO_HOME, demoDelay } = await import("../../features/start/sample-data");
      return demoDelay(DEMO_HOME);
    },
  });
}

/** Home · today (design board 03). */
export default function HomeScreen() {
  const t = useT(homeMessages);
  const locale = useLocale();
  const { demo } = useRuntime();
  const connection = useConnectionState();
  const user = useSession((s) => s.user);
  const summary = useHomeSummary();

  // Signed out (or a demo session that was ended): sign in first.
  if (connection === "signed-out" || (demo && !user)) return <Navigate to="/login" replace />;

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
