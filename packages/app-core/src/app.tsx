import { DemoBadge, StateNotice } from "@dewee/ui";
import { type ReactElement, type ReactNode, Suspense, useMemo } from "react";
import { createBrowserRouter, createHashRouter, Link, Navigate, Outlet, type RouteObject, RouterProvider } from "react-router";
import { configureDraftStore } from "./features/conversation/draft-persistence";
import { DraftsRestored } from "./features/conversation/drafts-restored";
import { WindowCloseGuard } from "./features/conversation/window-close-guard";
import { DeepLinkFollower } from "./features/deeplinks/follow";
import { SessionObserver, SessionScoped } from "./features/start/session-observer";
import { ROUTES, type ScreenRoute } from "./routes";
import { type Runtime, RuntimeProvider, useAvailability, useConnectionState, useGateReason, useRuntime, useT } from "./runtime";
import { AppShell, PageFallback, type ScreenHandle, Unavailable } from "./shell/app-shell";
import { useAppStatus, withAppStatus } from "./shell/app-status";
import { DeviceStopLane } from "./shell/device-control";
import { shellMessages } from "./shell/messages";
import { ScopedDataRegistrar } from "./shell/session";
import { BootGate, DarkFrame, RouteError, UnsupportedVersion } from "./shell/system-states";

/** Design reference pages (states, tokens, widgets) exist only in development and beta builds. */
const SHOW_DESIGN_ROUTES = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";

/**
 * Route gate driven by capability negotiation. `gated` shows why the feature is absent
 * (no sign-in yet, the server does not offer it, or what its capability read said), and a
 * skeleton while that read is in flight; `dark` renders the screen inside a shell frame that
 * marks it off in this build; `live` and `demo` render the screen.
 */
export function Gate({ route }: { route: Pick<ScreenRoute, "feature" | "orFeature" | "component"> }) {
  const availability = useAvailability(route.feature ?? "chat");
  const reason = useGateReason(route.feature ?? "chat");
  const connection = useConnectionState();
  const other = useAvailability(route.orFeature ?? route.feature ?? "chat");
  const Screen = route.component;
  if (route.feature && availability === "gated" && !(route.orFeature && other === "live")) {
    if (connection === "signed-out" || reason === "signed-out") return <Unavailable reason="signed-out" />;
    // Never the previous workspace's state: nothing shows until the read answers.
    if (reason === "pending") return <PageFallback />;
    return <Unavailable reason={reason ?? "server"} />;
  }
  if (route.feature && availability === "dark")
    return (
      <DarkFrame>
        <Screen />
      </DarkFrame>
    );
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

/** Full-bleed screens (sign-in, onboarding) still mark fixture content. */
function BareFrame({ children }: { children: ReactNode }) {
  const t = useT(shellMessages);
  const { demo } = useRuntime();
  return (
    <>
      {demo && (
        <div style={{ position: "fixed", top: 12, right: 12, zIndex: 40 }}>
          <DemoBadge label={t("demo")} title={t("demoTitle")} />
        </div>
      )}
      <Suspense fallback={<PageFallback />}>{children}</Suspense>
    </>
  );
}

/** Every route renders under this root's session observer, which owns its session scope. */
function SessionRoot() {
  return (
    <SessionObserver>
      <Outlet />
      {/* Inside the router and outside the session scope: a link may switch workspace. */}
      <DeepLinkFollower />
    </SessionObserver>
  );
}

/** Screens drawn without any shell chrome: the bare routes plus the token sheet. */
const CHROMELESS = new Set<ScreenRoute["id"]>(["tokens"]);
const isBare = (r: ScreenRoute) => r.bare === true || CHROMELESS.has(r.id);

/**
 * Nothing a route holds for one session may outlive it, so each route's whole element
 * (the shared shell layout included) is session scoped. Sign-in is the exception: it
 * stays mounted through its own sign-in and switch so it can return the user to where
 * they were.
 */
const scoped = (r: ScreenRoute, element: ReactElement): ReactElement =>
  r.id === "login" ? (
    element
  ) : (
    <SessionScoped>
      <DraftsRestored fallback={<PageFallback />}>{element}</DraftsRestored>
    </SessionScoped>
  );

/** The app's route tree: every route under the session observer. Exported for tests of the real tree. */
export function buildRoutes(routes: readonly ScreenRoute[] = ROUTES, showDesign = SHOW_DESIGN_ROUTES): RouteObject[] {
  const visible = routes.filter((r) => showDesign || !r.path.startsWith("/design/"));
  return [
    {
      element: <SessionRoot />,
      children: [
        ...visible.filter(isBare).map((r) => ({
          path: r.path,
          handle: { screen: r.id } satisfies ScreenHandle,
          errorElement: <RouteError />,
          element: scoped(
            r,
            <BareFrame>
              <Gate route={r} />
            </BareFrame>,
          ),
        })),
        {
          // One shell layout for every shell screen, so navigating keeps the shell mounted.
          element: (
            <SessionScoped>
              <DraftsRestored fallback={<PageFallback />}>
                <AppShell>
                  <Outlet />
                </AppShell>
              </DraftsRestored>
            </SessionScoped>
          ),
          errorElement: <RouteError />,
          children: [
            ...visible
              .filter((r) => !isBare(r))
              .map((r) => ({
                path: r.path,
                handle: { screen: r.id } satisfies ScreenHandle,
                element: <Gate route={r} />,
                errorElement: <RouteError />,
              })),
            // Earlier name of the control modes page; keeps saved links and bookmarks working.
            { path: "/devices/control", element: <Navigate to="/devices/modes" replace /> },
            { path: "*", element: <NotFound /> },
          ],
        },
      ],
    },
  ];
}

/** Web uses path URLs (deep links, PWA); desktop uses hash URLs inside the bundled shell. */
export function createRouter(kind: "browser" | "hash") {
  return kind === "browser" ? createBrowserRouter(buildRoutes()) : createHashRouter(buildRoutes());
}

/** An incompatible server replaces the whole app with one explained next action. */
function StatusGate({ children }: { children: ReactNode }) {
  const unsupported = useAppStatus((s) => s.unsupported);
  return unsupported ? <UnsupportedVersion /> : <BootGate>{children}</BootGate>;
}

export function App({ runtime, router }: { runtime: Runtime; router: ReturnType<typeof createRouter> }) {
  // Before any screen or sign-out: where this host keeps drafts across restarts.
  configureDraftStore(runtime.drafts ?? null);
  // Transport outcomes drive the app-level states (rate limit, degraded, unsupported).
  const observed = useMemo<Runtime>(() => ({ ...runtime, transport: withAppStatus(runtime.transport) }), [runtime]);
  return (
    <RuntimeProvider runtime={observed}>
      {/* Lets the session-end routine clear the query cache from outside React. */}
      <ScopedDataRegistrar />
      {/* Outside the router and the status gate: the stop control works on every screen. */}
      <DeviceStopLane />
      <StatusGate>
        <RouterProvider router={router} />
      </StatusGate>
      {/* Desktop: asks before the window closes while unsent text would be lost. */}
      <WindowCloseGuard />
    </RuntimeProvider>
  );
}
