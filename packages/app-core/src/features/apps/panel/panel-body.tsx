import { DemoBadge, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useLocale, useRuntime, useT } from "../../../runtime";
import { ReadRetry, useRetryInPlace } from "../../../shared/retry-action";
import { detailHref } from "../dock";
import { appsMessages } from "../messages";
import { useAppsData } from "../use-apps-data";
import { AppFrame } from "./app-frame";
import { loadDemoView } from "./demo-view-loader";
import { panelHostMessages } from "./messages";

/**
 * What a room's mini-app panel shows for one pinned app.
 *
 * - Stable builds: no Gateway method lists mini-apps or serves their `ui://` views yet,
 *   so the server lists none and `fallback` (the room's honest unavailable notice) shows.
 * - Desktop: the desktop shell's content policy forbids frames until the isolation has
 *   passed real WebView escape tests, so the panel says so instead of a blank frame.
 * - Demo builds on the web: an installed catalog app opens its sample view in the
 *   sandboxed frame, under the DEMO DATA marker, with sample data sent over the bridge.
 */
/** The sample view for the panel, shared by every panel that opens one. */
const VIEW_KEY = ["apps", "panel-view"] as const;

export function MiniAppPanelBody({
  appId,
  name,
  fallback,
  onReopen,
}: {
  appId: string;
  /** The app's display name, used in every message; the raw id is never shown. */
  name: string;
  fallback: ReactNode;
  onReopen?(): void;
}) {
  const t = useT(panelHostMessages);
  const ta = useT(appsMessages);
  const locale = useLocale();
  const { platform } = useRuntime();
  const { enabled, query, queryKey } = useAppsData("apps");
  const desktop = platform === "desktop";
  const view = useQuery({
    queryKey: VIEW_KEY,
    queryFn: loadDemoView,
    enabled: enabled && !desktop,
    staleTime: Number.POSITIVE_INFINITY,
  });
  // Try again keeps the notice and its button in place while the retry runs.
  const dataShown = useRetryInPlace({ ...query, queryKey });
  const viewShown = useRetryInPlace({ ...view, queryKey: VIEW_KEY });

  if (!enabled) return <>{fallback}</>;
  const listed = query.data?.catalog.find((e) => e.id === appId);
  const entry = listed?.installed && listed.trust !== "mcp" ? listed : undefined;
  const aboutLink = (
    <Link className="btn btn-sm" to={detailHref(appId)}>
      {t("aboutApp")}
    </Link>
  );
  // Listed but not openable here: say why, rather than the build-wide "switched off" notice.
  if (query.isSuccess && listed && !entry) {
    return (
      <div style={{ padding: 12 }}>
        <StateNotice
          title={t("notHereTitle", { name })}
          body={t(listed.trust === "mcp" ? "serverAppBody" : "notInstalledBody")}
          action={aboutLink}
        />
      </div>
    );
  }
  if (query.isSuccess && !entry) return <>{fallback}</>;

  if (desktop) {
    return (
      <div style={{ padding: 12 }}>
        <StateNotice title={t("desktopOffTitle")} body={t("desktopOffBody")} action={aboutLink} />
      </div>
    );
  }
  if (dataShown.failed || viewShown.failed) {
    // Either read may have failed; Try again asks again for each one that did.
    const shown = dataShown.failed ? dataShown : viewShown;
    return (
      <div style={{ padding: 12 }}>
        <StateNotice
          tone="bad"
          title={t("loadErrorTitle", { name })}
          body={t("loadErrorBody")}
          action={
            <ReadRetry
              error={shown.error}
              busy={dataShown.busy || viewShown.busy}
              onRetry={() => {
                if (dataShown.failed) dataShown.retry();
                if (viewShown.failed) viewShown.retry();
              }}
            />
          }
        />
      </div>
    );
  }
  if (!entry || !view.data) {
    return (
      <div className="col" style={{ padding: 12, gap: 8 }}>
        <span className="sr" role="status">
          {t("loading", { name })}
        </span>
        <Skeleton lines={4} />
      </div>
    );
  }
  return (
    <div className="col" style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
      <div className="row" style={{ padding: "8px 12px 0" }}>
        <DemoBadge label={ta("demo")} title={ta("demoTitle")} />
      </div>
      <AppFrame
        key={appId}
        name={entry.name}
        onReopen={onReopen}
        document={view.data.SAMPLE_VIEW_DOCUMENT}
        toolResult={view.data.sampleToolResult(entry, query.data?.profiles[entry.id], locale, ta("demo"))}
      />
      {/* A trusted control after the frame: Tab out of the view lands back in the panel. */}
      <div className="row" style={{ padding: 12 }}>
        {aboutLink}
      </div>
    </div>
  );
}
