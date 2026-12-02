import { appViewOrigin } from "@dewee/core";
import { Button, DemoBadge, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useLocale, useRuntime, useT } from "../../../runtime";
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
 * - No sandbox origin (`Runtime.appViewOrigin`): the host does not serve the view proxy,
 *   or its isolation has not passed review on this platform, so the panel says views are
 *   off instead of showing a blank frame. Enablement is the host's data, not a platform check.
 * - Demo builds with a sandbox origin: an installed catalog app opens its sample view
 *   through the proxy, under the DEMO DATA marker, with sample data sent over the bridge.
 */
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
  const runtime = useRuntime();
  const origin = appViewOrigin(runtime.appViewOrigin, window.location.origin);
  const { enabled, query } = useAppsData("apps");
  const view = useQuery({
    queryKey: ["apps", "panel-view"],
    queryFn: loadDemoView,
    enabled: enabled && origin !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });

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
  if (query.isError || view.isError) {
    return (
      <div style={{ padding: 12 }}>
        <StateNotice
          tone="bad"
          title={t("loadErrorTitle", { name })}
          body={t("loadErrorBody")}
          action={
            <Button
              onClick={() => {
                if (query.isError) void query.refetch();
                if (view.isError) void view.refetch();
              }}
            >
              {t("retry")}
            </Button>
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
        origin={origin}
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
