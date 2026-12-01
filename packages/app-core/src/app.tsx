import { StateNotice } from "@dewee/ui";
import { Suspense } from "react";
import { createBrowserRouter, createHashRouter, Link, Outlet, type RouteObject, RouterProvider } from "react-router";
import { SessionObserver } from "./features/start/session-observer";
import { ROUTES, type ScreenRoute } from "./routes";
import { type Runtime, RuntimeProvider, useAvailability, useT } from "./runtime";
import { AppShell, PageFallback, Unavailable } from "./shell/app-shell";
import { shellMessages } from "./shell/messages";

function Gate({ route }: { route: ScreenRoute }) {
  const availability = useAvailability(route.feature ?? "chat");
  const Screen = route.component;
  if (route.feature && availability === "gated") return <Unavailable />;
  return <Screen />;
}

function NotFound() {
  const t = useT(shellMessages);
  return (
    <main className="main" style={{ padding: 28 }}>
      <StateNotice
        title={t("notFound")}
        action={
          <Link className="btn" to="/">
            {t("backHome")}
          </Link>
        }
      />
    </main>
  );
}

/** Every route renders under the session observer, so session changes are handled app-wide. */
function SessionRoot() {
  return (
    <>
      <SessionObserver />
      <Outlet />
    </>
  );
}

function buildRoutes(): RouteObject[] {
  return [{ element: <SessionRoot />, children: screenRoutes() }];
}

function screenRoutes(): RouteObject[] {
  return [
    ...ROUTES.filter((r) => r.bare).map((r) => ({
      path: r.path,
      element: (
        <Suspense fallback={<PageFallback />}>
          <Gate route={r} />
        </Suspense>
      ),
    })),
    ...ROUTES.filter((r) => !r.bare).map((r) => ({
      path: r.path,
      element: (
        <AppShell>
          <Gate route={r} />
        </AppShell>
      ),
    })),
    {
      path: "*",
      element: (
        <AppShell>
          <NotFound />
        </AppShell>
      ),
    },
  ];
}

/** Web uses path URLs (deep links, PWA); desktop uses hash URLs inside the bundled shell. */
export function createRouter(kind: "browser" | "hash") {
  return kind === "browser" ? createBrowserRouter(buildRoutes()) : createHashRouter(buildRoutes());
}

export function App({ runtime, router }: { runtime: Runtime; router: ReturnType<typeof createRouter> }) {
  return (
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>
  );
}
