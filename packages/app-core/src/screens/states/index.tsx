import { Skeleton, StateNotice } from "@dewee/ui";
import { lazy, Suspense } from "react";
import { Link } from "react-router";
import { PageHeader, SampleBadge } from "../../features/start/page-header";
import { useRuntime, useT } from "../../runtime";
import { statesMessages } from "./messages";

/**
 * The catalog is sample content. Stable builds fold this condition to false and drop
 * the reference module from the bundle; a runtime `demo` check alone would not.
 */
const StatesReference = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? lazy(() => import("./states-reference")) : null;

/**
 * System states catalog (design board 30) plus the states the design did not draw.
 * It renders sample content, so it is shown only in a demo build and runtime.
 */
export default function StatesScreen() {
  const t = useT(statesMessages);
  const { demo } = useRuntime();
  const Reference = demo ? StatesReference : null;
  return (
    <main className="main">
      <div className="st-page" style={{ gap: 18 }}>
        <PageHeader eyebrow={t("eyebrow")} title={t("title")} emphasis={t("titleEm")} badge={<SampleBadge />} />
        {Reference ? (
          <Suspense fallback={<Skeleton lines={4} />}>
            <Reference />
          </Suspense>
        ) : (
          <StateNotice
            title={t("previewOnly")}
            body={t("previewOnlyBody")}
            action={
              <Link className="btn" to="/">
                {t("backHome")}
              </Link>
            }
          />
        )}
      </div>
    </main>
  );
}
