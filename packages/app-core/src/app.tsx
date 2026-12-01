import { StateNotice } from "@dewee/ui";
import { type ReactElement, Suspense } from "react";
import { createBrowserRouter, createHashRouter, Link, Outlet, type RouteObject, RouterProvider } from "react-router";
import { WindowCloseGuard } from "./features/conversation/window-close-guard";
import { SessionObserver, SessionScoped } from "./features/start/session-observer";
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

/** Every route renders under this root's session observer, which owns its session scope. */
function SessionRoot() {
  return (
    <SessionObserver>
      <Outlet />
    </SessionObserver>
  );
}

/** The app's route tree: every route under the session observer. Exported for tests of the real tree. */
export function buildRoutes(): RouteObject[] {
  return [{ element: <SessionRoot />, children: screenRoutes() }];
}

/**
 * Nothing a route holds for one session may outlive it, so each route's whole element
 * (shell included) is session scoped. Sign-in is the exception: it stays mounted
 * through its own sign-in and switch so it can return the user to where they were.
 */
const scoped = (r: ScreenRoute, element: ReactElement): ReactElement =>
  r.id === "login" ? element : <SessionScoped>{element}</SessionScoped>;

function screenRoutes(): RouteObject[] {
  return [
    ...ROUTES.filter((r) => r.bare).map((r) => ({
      path: r.path,
      element: scoped(
        r,
        <Suspense fallback={<PageFallback />}>
          <Gate route={r} />
        </Suspense>,
      ),
    })),
    ...ROUTES.filter((r) => !r.bare).map((r) => ({
      path: r.path,
      element: scoped(
        r,
        <AppShell>
          <Gate route={r} />
        </AppShell>,
      ),
    })),
    {
      path: "*",
      element: (
        <SessionScoped>
          <AppShell>
            <NotFound />
          </AppShell>
        </SessionScoped>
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
      <WindowCloseGuard />
    </RuntimeProvider>
  );
}
