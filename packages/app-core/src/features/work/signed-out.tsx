import { StateNotice } from "@dewee/ui";
import { useId } from "react";
import { Link, useLocation } from "react-router";
import { useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { laneMessages } from "../agents/messages";
import { useSignInSession } from "../start/sign-in-adapter";

/**
 * True when a work screen has nobody to read data for and nobody is on the way: no
 * identity, and the sign-in adapter reports no session. Work data is read only for a
 * signed-in identity, so without this the screen would wait forever.
 *
 * While the adapter is still loading, or reports a session whose identity the session
 * observer has not shown yet, this stays false and the screen keeps its brief loading state.
 */
export function useWorkSignedOut(): boolean {
  const hasUser = useSession((s) => s.user !== null);
  const { session } = useSignInSession();
  return !hasUser && session.status === "signed-out";
}

/**
 * The signed-out state of a work screen, with sign-in as its one action; sign-in returns here.
 * The page heading is for screen-reader navigation; the notice looks like the error states.
 */
export function WorkSignedOut() {
  const t = useT(laneMessages);
  const location = useLocation();
  const headingId = useId();
  return (
    <main className="main" style={{ padding: 28 }} aria-labelledby={headingId}>
      <h1 id={headingId} className="sr">
        {t("signedOutTitle")}
      </h1>
      <StateNotice
        title={t("signedOutTitle")}
        body={t("signedOutBody")}
        action={
          <Link className="btn-p" to="/login" state={{ from: `${location.pathname}${location.search}${location.hash}` }}>
            {t("signIn")}
          </Link>
        }
      />
    </main>
  );
}
