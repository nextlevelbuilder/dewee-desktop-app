import { formatTime, type Vars } from "@dewee/core";
import { Button, logoUrl, Skeleton, StateNotice } from "@dewee/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { DESKTOP_RELEASES_URL } from "../features/start/build-info";
import { ReviewCertificate } from "../features/start/review-certificate";
import type { CertificateProblem } from "../features/start/server-trust";
import { useCertificateCopy, useCertificateWarning } from "../features/start/use-certificate-warning";
import { useWorkspaceWatch } from "../features/start/workspace-watch";
import { useLocale, useRuntime, useT } from "../runtime";
import { useSignOutAction } from "./account-menu";
import { LOAD_TIMEOUT_MS, rateLimitRemainingSeconds, type StatusArea, useAppStatus } from "./app-status";
import { isolatedName } from "./isolated-name";
import { useHeadingFocusAfter } from "./main-heading-focus";
import { shellMessages } from "./messages";
import { usePwaHost } from "./pwa";
import { type SessionWorkspace, type SwitchFailure, switchWorkspace, useClearWorkspaceData, useSession } from "./session";

type ShellKey = keyof (typeof shellMessages)["en"];
type T = (key: ShellKey, vars?: Vars) => string;

export function formatWait(seconds: number, t: T): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? t("minutesSeconds", { m, s }) : t("seconds", { s });
}

function useTimedOut(ms: number): boolean {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setTimedOut(true), ms);
    return () => clearTimeout(id);
  }, [ms]);
  return timedOut;
}

/**
 * Reload the page. A plain reload keeps the installed app shell, so it also works offline;
 * `fromNetwork` bypasses it and is only for a server that needs a different client version.
 */
function ReloadButton({ primary, fromNetwork }: { primary?: boolean; fromNetwork?: boolean }) {
  const t = useT(shellMessages);
  const pwa = usePwaHost();
  return (
    <Button variant={primary ? "primary" : "secondary"} onClick={() => (fromNetwork ? void pwa.reloadFromNetwork() : pwa.reload())}>
      {t("reload")}
    </Button>
  );
}

function SlowNotice() {
  const t = useT(shellMessages);
  const certificate = useCertificateCopy();
  const pwa = usePwaHost();
  return (
    <StateNotice
      tone="warn"
      title={t("slowTitle")}
      body={certificate.body(t("slowBody"))}
      action={
        <Button variant="primary" onClick={() => pwa.reload()}>
          {t("retry")}
        </Button>
      }
    />
  );
}

/** Content placeholder while a route chunk loads. */
export function PageFallback() {
  const t = useT(shellMessages);
  const timedOut = useTimedOut(LOAD_TIMEOUT_MS);
  return (
    <div className="main" style={{ padding: 28 }}>
      {timedOut ? (
        <SlowNotice />
      ) : (
        <div style={{ maxWidth: 560 }}>
          <span className="sr">{t("loading")}</span>
          <Skeleton lines={4} />
        </div>
      )}
    </div>
  );
}

/** Whole-shell placeholder for bootstrap and workspace switches: no previous workspace content. */
export function ShellSkeleton({ label }: { label: string }) {
  return (
    <div className="shell" aria-busy="true">
      <div className="topbar">
        <span className="brand">
          <img src={logoUrl} alt="" />
        </span>
        <div className="bar" style={{ width: 140, height: 14 }} />
        <span className="grow" />
        <div className="bar" style={{ width: 28, height: 28, borderRadius: "50%" }} />
      </div>
      <div className="body">
        <div className="rail" aria-hidden="true">
          {Array.from({ length: 6 }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder tiles never reorder
            <span key={i} className="skel-ri" />
          ))}
        </div>
        <div className="main" style={{ padding: 28 }}>
          <p className="small muted" role="status" style={{ marginTop: 0 }}>
            {label}
          </p>
          <div style={{ maxWidth: 560 }}>
            <Skeleton lines={5} />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Bootstrap gate: skeleton while the session starts, error with Retry if it never does. */
export function BootGate({ children }: { children: ReactNode }) {
  const t = useT(shellMessages);
  const boot = useAppStatus((s) => s.boot);
  const dispatch = useAppStatus((s) => s.dispatch);
  useEffect(() => {
    if (boot !== "pending") return;
    const id = setTimeout(() => dispatch({ type: "boot-timeout" }), LOAD_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [boot, dispatch]);
  if (boot === "pending") return <ShellSkeleton label={t("loadingApp")} />;
  if (boot === "timeout")
    return (
      <main className="main" style={{ padding: 28 }}>
        <SlowNotice />
      </main>
    );
  return <>{children}</>;
}

/** Route error element: a failed chunk load or render error gets a human message and Reload. */
export function RouteError() {
  const t = useT(shellMessages);
  return (
    <main className="main" style={{ padding: 28 }}>
      <StateNotice
        tone="bad"
        title={t("loadFailedTitle")}
        body={t("loadFailedBody")}
        action={
          <>
            <ReloadButton primary />
            <Link className="btn" to="/">
              {t("backHome")}
            </Link>
          </>
        }
      />
    </main>
  );
}

/** Full-page notice when the server speaks a protocol this client does not support. */
export function UnsupportedVersion() {
  const t = useT(shellMessages);
  const { platform, openExternal } = useRuntime();
  const unsupported = useAppStatus((s) => s.unsupported);
  if (!unsupported) return null;
  return (
    <main className="main" style={{ padding: 28, display: "grid", placeItems: "start center" }}>
      <StateNotice
        tone="warn"
        title={t("unsupportedTitle")}
        body={
          <>
            <p style={{ margin: 0 }}>{platform === "desktop" ? t("unsupportedDesktop") : t("unsupportedWeb")}</p>
            <details className="tech">
              <summary>{t("techDetails")}</summary>
              <pre>
                {t("clientProtocol", { v: unsupported.client })}
                {"\n"}
                {t("serverProtocol", { v: unsupported.server ?? t("unknown") })}
              </pre>
            </details>
          </>
        }
        action={
          platform === "desktop" ? (
            <Button variant="primary" onClick={() => openExternal(DESKTOP_RELEASES_URL)}>
              {t("getLatest")}
            </Button>
          ) : (
            <ReloadButton primary fromNetwork />
          )
        }
      />
    </main>
  );
}

const AREA_KEY: Record<StatusArea, ShellKey> = {
  chat: "areaChat",
  agents: "areaAgents",
  sessions: "areaSessions",
  tasks: "areaTasks",
  approvals: "areaApprovals",
  usage: "areaUsage",
  devices: "areaDevices",
  devboxes: "areaDevboxes",
  knowledge: "areaKnowledge",
  audit: "areaAudit",
  connectors: "areaConnectors",
  workspace: "areaWorkspace",
  other: "areaOther",
};

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function RateLimitBanner() {
  const t = useT(shellMessages);
  const rateLimit = useAppStatus((s) => s.rateLimit);
  const dispatch = useAppStatus((s) => s.dispatch);
  const now = useNow(rateLimit !== null);
  const remaining = rateLimitRemainingSeconds({ rateLimit }, now);
  useEffect(() => {
    if (rateLimit && remaining === 0) dispatch({ type: "tick", now: Date.now() });
  }, [rateLimit, remaining, dispatch]);
  if (!rateLimit || remaining === 0) return null;
  const time = formatWait(remaining, t);
  return (
    <div className="sysbanner warn">
      <b className="s13">{t("rateLimitedTitle")}</b>
      {/* The live region below announces once; the ticking countdown stays out of it. */}
      <span className="grow" aria-hidden="true">
        {rateLimit.autoRetry ? t("rateLimitedAuto", { time }) : t("rateLimitedManual", { time })}
      </span>
    </div>
  );
}

function DegradedBanner() {
  const t = useT(shellMessages);
  const locale = useLocale();
  const degraded = useAppStatus((s) => s.degraded);
  const refused = useCertificateWarning() !== null;
  const entries = Object.entries(degraded) as [StatusArea, { lastUpdate: number | null }][];
  if (entries.length === 0) return null;
  const areas = entries.map(([a]) => t(AREA_KEY[a])).join(", ");
  const times = entries.map(([, d]) => d.lastUpdate).filter((n): n is number => n !== null);
  const body =
    times.length > 0
      ? t("degradedBody", { areas, time: formatTime(new Date(Math.min(...times)), locale) })
      : t(refused ? "degradedRefused" : "degradedNever", { areas });
  return (
    <div className="sysbanner warn">
      <b className="s13">{t("degradedTitle")}</b>
      <span className="grow">{body}</span>
    </div>
  );
}

const SWITCH_FAILURE_KEY: Record<SwitchFailure, ShellKey> = {
  refused: "switchRefused",
  failed: "switchFailed",
  mismatch: "switchMismatch",
  timeout: "switchTimeout",
  incomplete: "switchIncomplete",
};

function switchFailedText(t: T, failed: { target: SessionWorkspace; reason: SwitchFailure }, current: SessionWorkspace | null): string {
  return t(SWITCH_FAILURE_KEY[failed.reason], { name: failed.target.name, current: current?.name ?? "" });
}

/**
 * Why a switch did not happen. Only a definite refusal, or a switch the host gave up, names the
 * current workspace and can be dismissed; otherwise the active workspace is unknown, and the banner stays until the
 * session layer confirms it.
 */
function SwitchFailedBanner() {
  const t = useT(shellMessages);
  const failed = useSession((s) => s.switchFailed);
  const current = useSession((s) => s.workspace);
  const late = useSession((s) => s.lateSwitch);
  if (late)
    return (
      <div className="sysbanner warn">
        <span className="grow">{t("switchLate", { name: late.name })}</span>
        <Button small onClick={() => useSession.setState({ lateSwitch: null })}>
          {t("close")}
        </Button>
      </div>
    );
  if (!failed) return null;
  return (
    <div className="sysbanner bad">
      <span className="grow">{switchFailedText(t, failed, current)}</span>
      {(failed.reason === "refused" || failed.reason === "incomplete") && (
        <Button small onClick={() => useSession.setState({ switchFailed: null })}>
          {t("close")}
        </Button>
      )}
    </div>
  );
}

/**
 * The first workspace that became ready while another one is in use, and that this host can switch
 * to. An offer only: the person stays where they are until they press Open.
 */
function useReadyOffer(): SessionWorkspace | null {
  const { ready } = useWorkspaceWatch();
  const current = useSession((s) => s.workspace);
  const switcher = useSession((s) => s.switcher);
  if (!switcher || !current) return null;
  return ready.find((w) => w.id !== current.id) ?? null;
}

function WorkspaceReadyBanner() {
  const t = useT(shellMessages);
  const offer = useReadyOffer();
  const { dismiss } = useWorkspaceWatch();
  const clearScopedData = useClearWorkspaceData();
  if (!offer) return null;
  return (
    <FocusReturningBanner>
      <span className="grow" style={{ overflowWrap: "anywhere" }}>
        {t("workspaceReady", { name: isolatedName(offer.name || t("workspaceUnnamed")) })}
      </span>
      <Button small onClick={() => void switchWorkspace(offer, clearScopedData)}>
        {t("openWorkspace")}
      </Button>
      <Button small onClick={() => dismiss(offer)}>
        {t("close")}
      </Button>
    </FocusReturningBanner>
  );
}

/** A banner whose own buttons make it go: the focus then moves to the page's heading. */
function FocusReturningBanner({ children, tone }: { children: ReactNode; tone?: "bad" }) {
  const banner = useRef<HTMLDivElement>(null);
  useHeadingFocusAfter(banner);
  return (
    <div className={tone ? `sysbanner ${tone}` : "sysbanner"} ref={banner}>
      {children}
    </div>
  );
}

/**
 * A sign-out from the account menu: in progress (the menu has closed by then), or one that
 * left the account signed in, with Retry.
 */
function SignOutBanner() {
  const t = useT(shellMessages);
  const signingOut = useSession((s) => s.signingOut);
  const failed = useSession((s) => s.signOutFailed);
  const retry = useSignOutAction();
  if (signingOut)
    return (
      <div className="sysbanner" aria-busy="true">
        <span className="grow">{t("signingOut")}</span>
      </div>
    );
  if (!failed) return null;
  return (
    <div className="sysbanner bad">
      <span className="grow">{failed === "timeout" ? t("signOutTimeout") : t("signOutFailed")}</span>
      <Button small variant="primary" onClick={retry.request}>
        {t("retry")}
      </Button>
      <Button small onClick={() => useSession.setState({ signOutFailed: null })}>
        {t("close")}
      </Button>
      {retry.dialog}
    </div>
  );
}

const CERTIFICATE_TEXT = {
  changed: ["certificateChangedTitle", "certificateChangedBody"],
  untrusted: ["certificateUntrustedTitle", "certificateUntrustedBody"],
} as const satisfies Record<CertificateProblem, readonly [ShellKey, ShellKey]>;

/** The standing certificate warning in words, or null. */
function useCertificateText(t: T): { origin: string; title: string; body: string } | null {
  const warning = useCertificateWarning();
  if (!warning) return null;
  const [title, body] = CERTIFICATE_TEXT[warning.problem];
  return { origin: warning.origin, title: t(title), body: t(body, { host: new URL(warning.origin).host }) };
}

/**
 * The signed-in server's certificate was refused. It offers the host's certificate window and
 * nothing else: nothing is trusted from here, and the account stays.
 */
function CertificateBanner() {
  const t = useT(shellMessages);
  const refused = useCertificateText(t);
  if (!refused) return null;
  return (
    <FocusReturningBanner tone="bad">
      <b className="s13">{refused.title}</b>
      <span className="grow" style={{ minWidth: 220, overflowWrap: "anywhere" }}>
        {refused.body}
      </span>
      <ReviewCertificate key={refused.origin} origin={refused.origin} />
    </FocusReturningBanner>
  );
}

/** One polite announcement per state change; countdown ticks are not re-announced. */
function useAnnouncement(t: T): string {
  const locale = useLocale();
  const rateLimit = useAppStatus((s) => s.rateLimit);
  const degraded = useAppStatus((s) => s.degraded);
  const failed = useSession((s) => s.switchFailed);
  const current = useSession((s) => s.workspace);
  const late = useSession((s) => s.lateSwitch);
  const signOutFailed = useSession((s) => s.signOutFailed);
  const { opened } = useWorkspaceWatch();
  const offer = useReadyOffer();
  const refused = useCertificateText(t);
  const [text, setText] = useState("");
  const until = rateLimit?.until;
  const auto = rateLimit?.autoRetry;
  const areas = Object.keys(degraded).sort().join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: announce only when the state identity changes, not every second
  useEffect(() => {
    const parts: string[] = [];
    if (refused) parts.push(`${refused.title}: ${refused.body}`);
    if (until !== undefined) {
      const time = formatWait(Math.max(1, Math.ceil((until - Date.now()) / 1000)), t);
      parts.push(auto ? t("rateLimitedAnnounceAuto", { time }) : t("rateLimitedAnnounceManual", { time }));
    }
    if (areas) {
      const names = (areas.split(",") as StatusArea[]).map((a) => t(AREA_KEY[a])).join(", ");
      parts.push(`${t("degradedTitle")}: ${names}`);
    }
    if (signOutFailed) parts.push(signOutFailed === "timeout" ? t("signOutTimeout") : t("signOutFailed"));
    if (late) parts.push(t("switchLate", { name: late.name }));
    else if (failed) parts.push(switchFailedText(t, failed, current));
    if (opened) parts.push(t("workspaceOpened", { name: isolatedName(opened.name || t("workspaceUnnamed")) }));
    if (offer) parts.push(t("workspaceReady", { name: isolatedName(offer.name || t("workspaceUnnamed")) }));
    setText(parts.join(" "));
  }, [until, auto, areas, failed, late, signOutFailed, opened, offer?.id, refused?.body, locale]);
  return text;
}

/** App-level banners above every screen, driven by transport and session signals. */
export function SystemBanners() {
  const t = useT(shellMessages);
  const announcement = useAnnouncement(t);
  return (
    <>
      {/* Stays readable by assistive technology while a dialog makes the page inert. */}
      <div className="sr" aria-live="polite" aria-atomic="true" data-isolate-keep="">
        {announcement}
      </div>
      <CertificateBanner />
      <SignOutBanner />
      <SwitchFailedBanner />
      <WorkspaceReadyBanner />
      <RateLimitBanner />
      <DegradedBanner />
    </>
  );
}

/** Shell frame for a privileged surface that ships switched off in this build. */
export function DarkFrame({ children }: { children: ReactNode }) {
  const t = useT(shellMessages);
  return (
    <div className="shell-main">
      <div className="sysbanner warn" role="note">
        <b className="s13">{t("darkTitle")}</b>
        <span className="grow">{t("darkBanner")}</span>
      </div>
      {children}
    </div>
  );
}

/** Localized placeholder for a screen that has not been built yet. No raw IDs. */
export function ScreenPlaceholder({ title }: { title?: string }) {
  const t = useT(shellMessages);
  return (
    <main className="main" style={{ padding: 28 }}>
      <StateNotice title={t("placeholderTitle", { page: title ?? t("thisPage") })} body={t("placeholderBody")} />
    </main>
  );
}
