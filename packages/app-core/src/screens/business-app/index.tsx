import { StateNotice } from "@dewee/ui";
import { Link, useParams } from "react-router";
import { appsMessages } from "../../features/apps/messages";
import { sourcesMessages } from "../../features/sources/messages";
import { isBusinessApp } from "../../features/sources/model";
import { BusinessAppView } from "../../features/sources/source-views";
import { useT } from "../../runtime";

const TITLE = { lich: "calendarApp", kho: "stockApp", "don-hang": "ordersApp" } as const;

/** One official business mini-app (calendar, stock, orders) over the workspace's connected sources. */
export default function BusinessAppScreen() {
  const { appId = "" } = useParams();
  const t = useT(sourcesMessages);
  const ta = useT(appsMessages);
  if (!isBusinessApp(appId)) {
    return (
      <main className="main">
        <div className="st-page">
          <StateNotice
            title={ta("notFoundTitle")}
            body={ta("notFoundBody")}
            action={
              <Link className="btn" to="/apps">
                {ta("browseApps")}
              </Link>
            }
          />
        </div>
      </main>
    );
  }
  return (
    <main className="main">
      <div className="st-page col" style={{ gap: 16 }}>
        <h1 className="h1">{t(TITLE[appId])}</h1>
        <BusinessAppView appId={appId} />
      </div>
    </main>
  );
}
