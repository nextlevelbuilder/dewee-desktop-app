import { Button, DemoBadge, Skeleton, StateNotice } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useLocale, useRuntime, useT } from "../../../runtime";
import { detailHref } from "../dock";
import { appsMessages } from "../messages";
import { useAppsData } from "../use-apps-data";
import { AppFrame } from "./app-frame";
import { panelHostMessages } from "./messages";

/**
 * Sample view loader. The build-time condition sits inline with the dynamic import so
 * stable builds fold it to the rejecting branch and never emit the sample document.
 */
const loadDemoView: () => Promise<typeof import("./demo-view")> =
  import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1"
    ? () => import("./demo-view")
    : () => Promise.reject(new Error("Demo data is not part of this build"));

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
export function MiniAppPanelBody({ appId, fallback }: { appId: string; fallback: ReactNode }) {
  const t = useT(panelHostMessages);
  const ta = useT(appsMessages);
  const locale = useLocale();
  const { platform } = useRuntime();
  const { enabled, query } = useAppsData("apps");
  const desktop = platform === "desktop";
  const view = useQuery({
    queryKey: ["apps", "panel-view"],
    queryFn: loadDemoView,
    enabled: enabled && !desktop,
    staleTime: Number.POSITIVE_INFINITY,
  });

  if (!enabled) return <>{fallback}</>;
  const entry = query.data?.catalog.find((e) => e.id === appId && e.installed && e.trust !== "mcp");
  if (query.isSuccess && !entry) return <>{fallback}</>;
  const name = entry?.name ?? appId;
  const aboutLink = (
    <Link className="btn btn-sm" to={detailHref(appId)}>
      {t("aboutApp")}
    </Link>
  );

  if (desktop) {
    return (
      <div style={{ padding: 12 }}>
        <StateNotice title={t("desktopOffTitle")} body={t("desktopOffBody")} action={aboutLink} />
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
        name={name}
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
