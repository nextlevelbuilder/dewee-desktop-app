import { useCallback, useEffect } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { AppsDataGate, DemoStateNotice, NotFoundNotice, PAGE_STYLE } from "../../features/apps/components";
import type { AppsData } from "../../features/apps/types";
import { useT } from "../../runtime";
import { installMessages } from "./messages";
import { REVIEW_CARD_ATTR, ReviewCard } from "./review-card";

function Review({ data, appId, onClose }: { data: AppsData; appId: string; onClose: () => void }) {
  const t = useT(installMessages);
  const entry = data.catalog.find((e) => e.id === appId);
  if (!entry) return <NotFoundNotice />;
  if (entry.trust === "mcp") {
    return (
      <DemoStateNotice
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
      <DemoStateNotice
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
      <DemoStateNotice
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

/** True when Escape belongs to something else: an editable field outside the review card. */
function escapeBelongsElsewhere(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const editable = target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])");
  return editable !== null && target.closest(`[${REVIEW_CARD_ATTR}]`) === null;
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
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // A modal on top (for example the command palette) owns Escape first, and so does
      // an unrelated field the user is typing in, such as the topbar search.
      if (document.querySelector('[aria-modal="true"]') || escapeBelongsElsewhere(e.target)) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <main className="main" style={{ ...PAGE_STYLE, alignItems: "center", background: "var(--paper-2)" }}>
      <AppsDataGate feature="app-install">{(data) => <Review data={data} appId={appId} onClose={close} />}</AppsDataGate>
    </main>
  );
}
