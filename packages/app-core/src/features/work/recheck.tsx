import { Button } from "@dewee/ui";
import type { QueryKey } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useT } from "../../runtime";
import { refetchPressed } from "../../shared/read-retry";
import { workMessages } from "./messages";

/** The parts of a query result a re-check needs. */
export interface RecheckQuery {
  /** The query's key, so a person's Check again asks for a fresh answer (`refetchPressed`). */
  queryKey: QueryKey;
  fetchStatus: "fetching" | "paused" | "idle";
  isError: boolean;
  refetch: () => unknown;
}

/**
 * State of the re-check that follows an unknown outcome. `children` renders only
 * once fresh server state is in: offline, in flight or failed re-checks say so
 * instead of presenting cached data as checked. Nothing is ever resent from here.
 */
export function Recheck({ query, children }: { query: RecheckQuery; children: ReactNode }) {
  const t = useT(workMessages);
  if (query.fetchStatus === "paused") return <>{t("recheckOffline")}</>;
  if (query.fetchStatus === "fetching") return <>{t("checking")}</>;
  if (query.isError) {
    return (
      <>
        {t("outcome.recheckFailed")}{" "}
        <Button small onClick={() => void refetchPressed(query)}>
          {t("checkAgain")}
        </Button>
      </>
    );
  }
  return <>{children}</>;
}
