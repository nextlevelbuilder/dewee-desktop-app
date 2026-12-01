import { StateNotice } from "@dewee/ui";
import { useCallback, useEffect } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { AppsDataGate, NotFoundNotice, PAGE_STYLE } from "../../features/apps/components";
import type { AppsData } from "../../features/apps/types";
import { useT } from "../../runtime";
import { installMessages } from "./messages";
import { ReviewCard } from "./review-card";

function Review({ data, appId, onClose }: { data: AppsData; appId: string; onClose: () => void }) {
  const t = useT(installMessages);
  const entry = data.catalog.find((e) => e.id === appId);
  if (!entry) return <NotFoundNotice />;
  if (entry.trust === "mcp") {
    return (
      <StateNotice
        title={t("mcpTitle")}
        body={t("mcpBody")}
        action={
          <Link className="btn" to="/plugins">
            {t("openConnectors")}
          </Link>
        }
      />
    );
  }
  if (entry.installed) {
    return (
      <StateNotice
        tone="ok"
        title={t("alreadyTitle")}
        body={t("alreadyBody", { name: entry.name })}
        action={
          <Link className="btn" to={`/apps/${entry.id}`}>
            {t("openApp", { name: entry.name })}
          </Link>
        }
      />
    );
  }
  const review = data.reviews[entry.id];
  if (!review) {
    return (
      <StateNotice
        title={t("noReviewTitle")}
        body={t("noReviewBody")}
        action={
          <Link className="btn" to={`/apps/${entry.id}`}>
            {t("openApp", { name: entry.name })}
          </Link>
        }
      />
    );
  }
  return <ReviewCard entry={entry} review={review} onClose={onClose} />;
}

/**
 * Pre-install review of a signed package. Everything the installer needs to judge is shown;
 * the install itself ships dark, so no grant or install request can leave this screen.
 */
export default function AppInstallScreen() {
  const { appId = "" } = useParams();
  const navigate = useNavigate();
  const close = useCallback(() => navigate("/apps"), [navigate]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A modal on top (for example the command palette) owns Escape first.
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <main className="main" style={{ ...PAGE_STYLE, alignItems: "center", background: "var(--paper-2)" }}>
      <AppsDataGate>{(data) => <Review data={data} appId={appId} onClose={close} />}</AppsDataGate>
    </main>
  );
}
