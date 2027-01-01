import { appViewOrigin } from "@dewee/core";
import { DemoBadge, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useAvailability, useLocale, useRuntime, useT } from "../../../runtime";
import { ReadRetry, useRetryInPlace } from "../../../shared/retry-action";
import { isBusinessApp } from "../../sources/model";
import { BusinessAppView } from "../../sources/source-views";
import { useCertificateCopy } from "../../start/use-certificate-warning";
import { detailHref } from "../dock";
import { appsMessages } from "../messages";
import { useAppsData } from "../use-apps-data";
import { AppFrame } from "./app-frame";
import { AppWindowFrame } from "./app-window-frame";
import { loadDemoView } from "./demo-view-loader";
import { panelHostMessages } from "./messages";

/**
 * What a room's mini-app panel shows for one pinned app.
 *
 * - Stable builds: no Gateway method lists mini-apps or serves their `ui://` views yet,
 *   so the server lists none and `fallback` (the room's honest unavailable notice) shows.
 * - No sandbox origin (`Runtime.appViewOrigin`): the host does not serve the view proxy,
 *   or its isolation has not passed review on this platform, so the panel says views are
 *   off instead of showing a blank frame. Enablement is the host's data, not a platform check.
 * - Demo builds with a sandbox origin: an installed catalog app opens its sample view
 *   through the proxy, under the DEMO DATA marker, with sample data sent over the bridge.
 *   On desktop (`Runtime.appViewWindow`) the view opens in the separate mini-app view
 *   window, never in this page (#158); the web host frames the proxy here.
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
  const certificate = useCertificateCopy();
  const ta = useT(appsMessages);
  const locale = useLocale();
  const runtime = useRuntime();
  const origin = appViewOrigin(runtime.appViewOrigin, window.location.origin);
  const { enabled, query, queryKey } = useAppsData("apps");
  const view = useQuery({
    queryKey: VIEW_KEY,
    queryFn: loadDemoView,
    enabled: enabled && origin !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  // Try again keeps the notice and its button in place while the retry runs.
  const dataShown = useRetryInPlace({ ...query, queryKey });
  const viewShown = useRetryInPlace({ ...view, queryKey: VIEW_KEY });
  const business = useAvailability("apps-business");

  // The official calendar, stock and orders apps read the workspace's connected sources
  // directly once the server offers them; they need no packaged view.
  if (business === "live" && isBusinessApp(appId)) {
    return (
      <div style={{ padding: 12 }}>
        <BusinessAppView appId={appId} />
      </div>
    );
  }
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

  if (origin === null) {
    return (
      <div style={{ padding: 12 }}>
        <StateNotice title={t("viewsOffTitle")} body={t("viewsOffBody")} action={aboutLink} />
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
          body={certificate.body(t("loadErrorBody"))}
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
      {runtime.appViewWindow ? (
        <AppWindowFrame
          key={appId}
          name={entry.name}
          host={runtime.appViewWindow}
          onReopen={onReopen}
          document={view.data.SAMPLE_VIEW_DOCUMENT}
          toolResult={view.data.sampleToolResult(entry, query.data?.profiles[entry.id], locale, ta("demo"))}
        />
      ) : (
        <AppFrame
          key={appId}
          name={entry.name}
          origin={origin}
          onReopen={onReopen}
          document={view.data.SAMPLE_VIEW_DOCUMENT}
          toolResult={view.data.sampleToolResult(entry, query.data?.profiles[entry.id], locale, ta("demo"))}
        />
      )}
      {/* A trusted control after the frame: Tab out of the view lands back in the panel. */}
      <div className="row" style={{ padding: 12 }}>
        {aboutLink}
      </div>
    </div>
  );
}
