import { Button } from "@dewee/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useRuntime, useT } from "../../runtime";
import { loginMessages } from "../../screens/login/messages";
import { SERVER_TRUST_QUERY } from "./server-trust";

/** Asks the desktop host to open its certificate window for `origin`. Nothing where there is no host. */
export function ReviewCertificate({ origin, primary }: { origin: string; primary?: boolean }) {
  const t = useT(loginMessages);
  const { serverTrust } = useRuntime();
  const queries = useQueryClient();
  const [state, setState] = useState<"idle" | "open" | "pinned" | "already-open" | "failed">("idle");
  if (!serverTrust) return null;
  const review = () => {
    if (state === "open") return;
    setState("open");
    serverTrust.review(origin).then(
      (outcome) => {
        setState(outcome === "pinned" || outcome === "already-open" ? outcome : "idle");
        void queries.invalidateQueries({ queryKey: SERVER_TRUST_QUERY });
      },
      () => setState("failed"),
    );
  };
  return (
    <div className="col" style={{ gap: 4, alignItems: "flex-start" }}>
      <Button
        type="button"
        variant={primary ? "primary" : "secondary"}
        small
        aria-disabled={state === "open" || undefined}
        onClick={review}
      >
        {t("reviewCertificate")}
      </Button>
      <span className="small muted" role="status">
        {state === "open" && t("certificateWindowOpen")}
        {state === "pinned" && t("certificatePinned")}
        {state === "already-open" && t("certificateWindowAlready")}
        {state === "failed" && t("certificateReviewFailed")}
      </span>
    </div>
  );
}
