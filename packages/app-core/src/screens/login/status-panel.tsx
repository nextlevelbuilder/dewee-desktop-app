import { Avatar, Button, Chip, Skeleton } from "@dewee/ui";
import { type Ref, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useRef } from "react";
import { formatCountdown, useSecondsLeft } from "../../features/start/countdown";
import { lockedServer } from "../../features/start/managed-server";
import { startMessages } from "../../features/start/messages";
import { OffButton } from "../../features/start/off-control";
import { SampleBadge } from "../../features/start/page-header";
import { ReviewCertificate } from "../../features/start/review-certificate";
import { useSignInAdapter } from "../../features/start/sign-in-adapter";
import { DEWEE_CLOUD_ORIGIN } from "../../features/start/sign-in-flow";
import type { SignInApi } from "../../features/start/use-sign-in";
import { useRuntime, useT } from "../../runtime";
import { loginMessages } from "./messages";
import { RemoveExcludedAccount, useAccountRemovals } from "./remove-excluded-account";
import { useErrorText } from "./sign-in-text";

/** The handoff card: explains, waits for the browser, or reports the outcome. */
export function HandoffCard({
  signIn,
  host,
  origin,
  noticeRef,
  noticeBodyId,
}: {
  signIn: SignInApi;
  host: string | null;
  origin: string | null;
  noticeRef: Ref<HTMLDivElement>;
  /** Id of the unavailable explanation, so the sign-in controls can point at it. */
  noticeBodyId: string;
}) {
  const t = useT(loginMessages);
  const ts = useT(startMessages);
  const { platform, openExternal } = useRuntime();
  const errorText = useErrorText();
  const reopenNote = useId();
  const seconds = useSecondsLeft(signIn.status === "waiting-browser" ? signIn.expiresAt : null);
  const shownHost = host ?? "";

  if (signIn.status === "unavailable") {
    return (
      <div ref={noticeRef} tabIndex={-1} className="card float pad col drum-corner" style={{ gap: 12, padding: 22 }} role="status">
        <div className="row">
          <Chip tone="neutral">{t("errTitle")}</Chip>
        </div>
        <h2 className="h2">{ts("signInUnavailableTitle")}</h2>
        <p id={noticeBodyId} className="sub s13" style={{ margin: 0 }}>
          {ts("signInUnavailableBody")}
        </p>
        {origin && host && (
          <div className="row">
            <Button onClick={() => openExternal(origin)}>{t("openInBrowser", { host })}</Button>
          </div>
        )}
      </div>
    );
  }

  if (signIn.status === "starting" || signIn.status === "waiting-browser") {
    const waiting = signIn.status === "waiting-browser";
    return (
      <div className="card float pad col drum-corner" style={{ gap: 12, padding: 22 }}>
        {/* Only the status and title are live; the per-second countdown is not announced. */}
        <div className="col" style={{ gap: 12 }} aria-live="polite">
          <div className="row wrap">
            <Chip>{t("waiting")}</Chip>
            <span className="small muted">{t("stepOf", { n: 2, m: 3 })}</span>
          </div>
          <h2 className="h2">{platform === "desktop" ? t("waitingTitleDesktop") : t("waitingTitleWeb")}</h2>
          <p className="sub s13" style={{ margin: 0 }}>
            {waiting ? t(platform === "desktop" ? "waitingBodyDesktop" : "waitingBodyWeb", { host: shownHost }) : t("starting")}
          </p>
          {waiting && signIn.hint === "other-account" && (
            <p className="s13" style={{ margin: 0 }}>
              {t("hintOtherAccount")}
            </p>
          )}
        </div>
        {signIn.simulated && <div className="small muted">{t("demoApproval")}</div>}
        <div className="row wrap">
          {platform === "desktop" &&
            (signIn.canReopen ? (
              <Button disabled={!waiting} onClick={signIn.reopen}>
                {t("openAgain")}
              </Button>
            ) : (
              <OffButton label={t("openAgain")} reasonId={reopenNote} />
            ))}
          <Button variant="ghost" onClick={signIn.cancel}>
            {t("cancel")}
          </Button>
        </div>
        {platform === "desktop" && !signIn.canReopen && (
          <div id={reopenNote} className="small muted">
            {t("openAgainUnavailable")}
          </div>
        )}
        {waiting && seconds !== null && (
          <div className="small muted" role="timer">
            {t("expiresIn", { time: formatCountdown(seconds) })}
          </div>
        )}
      </div>
    );
  }

  if (signIn.status === "error" && signIn.error && signIn.error !== "invalid-address" && signIn.error !== "not-https") {
    // A failed account switch is about that account's server, not the one on the form.
    const failed = signIn.failedAccount ?? { host, origin };
    return (
      <div className="card float pad col drum-corner" style={{ gap: 12, padding: 22 }} role="alert">
        <div className="row">
          <Chip tone={signIn.error === "expired" ? "warn" : "bad"}>{t("errTitle")}</Chip>
        </div>
        <p className="s13" style={{ margin: 0 }}>
          {errorText(signIn.error, failed.host, signIn.server)}
        </p>
        <div className="row">
          <Button variant="primary" onClick={signIn.retry}>
            {t("startAgain")}
          </Button>
        </div>
        {/* Dewee Cloud is never pinned or reviewed; the host refuses it too. */}
        {failed.origin &&
          failed.origin !== DEWEE_CLOUD_ORIGIN &&
          (signIn.error === "certificate-untrusted" || signIn.error === "certificate-changed") && (
            <ReviewCertificate key={failed.origin} origin={failed.origin} />
          )}
      </div>
    );
  }

  return (
    <div className="card float pad col drum-corner" style={{ gap: 12, padding: 22 }} aria-live="polite">
      <div className="row wrap">
        {signIn.status === "done" && <Chip tone="ok">{t("signedIn")}</Chip>}
        <span className="small muted">{t("stepOf", { n: signIn.status === "done" ? 3 : 1, m: 3 })}</span>
      </div>
      <h2 className="h2">{t("howTitle")}</h2>
      <p className="sub s13" style={{ margin: 0 }}>
        {t("howBody")}
      </p>
      {signIn.cancelled && <div className="small muted">{t("cancelled")}</div>}
    </div>
  );
}

/**
 * Keeps keyboard focus in `card` when what held it goes away: a row or dialog a reload
 * unmounted, or the Try again button once the list loads. Focus that was inside the card
 * and is now nowhere moves to `heading`. Focus the person moved elsewhere stays there.
 */
function useFocusKeptIn(card: RefObject<HTMLElement | null>, heading: RefObject<HTMLElement | null>) {
  const inside = useRef(false);
  // What lost focus to nowhere and is not yet settled. Settled by the next render or
  // microtask, whichever comes first, never by a timer a render could overtake.
  const left = useRef<Node | null>(null);
  const settle = useCallback(() => {
    const from = left.current;
    if (!from) return;
    left.current = null;
    // Still attached: the person blurred it. Detached: lost with the element that held it.
    inside.current = !from.isConnected;
  }, []);
  useEffect(() => {
    const el = card.current;
    if (!el) return;
    const onIn = () => {
      left.current = null;
      inside.current = true;
    };
    const onOut = (e: FocusEvent) => {
      const to = e.relatedTarget;
      if (to instanceof Node) {
        left.current = null;
        inside.current = el.contains(to);
        return;
      }
      // The window lost focus; the card's element keeps it, so nothing changed here.
      if (!document.hasFocus()) return;
      // Some engines report removing the focused element as a focusout while it is still
      // attached, so whether this was a blur is known only after the current render.
      left.current = e.target instanceof Node ? e.target : null;
      if (!left.current) inside.current = false;
      else queueMicrotask(settle);
    };
    el.addEventListener("focusin", onIn);
    el.addEventListener("focusout", onOut);
    return () => {
      el.removeEventListener("focusin", onIn);
      el.removeEventListener("focusout", onOut);
    };
  }, [card, settle]);
  useLayoutEffect(() => {
    settle();
    if (!inside.current) return;
    const now = document.activeElement;
    if (now && now !== document.body && now.isConnected) return;
    heading.current?.focus();
  });
}

export function AccountsCard({ signIn }: { signIn: SignInApi }) {
  const t = useT(loginMessages);
  const ts = useT(startMessages);
  const { platform, managedServer } = useRuntime();
  const busy = signIn.status === "starting" || signIn.status === "waiting-browser" || signIn.status === "done";
  // Accounts on a server the organization excludes stay listed but cannot be switched to;
  // the host refuses that too. A policy that cannot be used excludes every server, even
  // when the host could not name the accounts.
  const excluded = new Set(managedServer?.excludedAccounts ?? []);
  const allExcluded = managedServer?.state === "invalid";
  const allowed = lockedServer(managedServer);
  const lockedNote = allowed ? t("accountLocked", { host: allowed.host }) : t("accountLockedNone");
  const lockedNoteId = useId();
  const heading = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  useFocusKeptIn(card, heading);
  const { adapter } = useSignInAdapter();
  const removals = useAccountRemovals({
    adapter,
    accounts: signIn.accounts,
    failed: signIn.accountsFailed,
    reload: signIn.reloadAccounts,
    heading,
  });
  // A removed account leaves at once; the reload keeps the other rows until its list arrives.
  const listed = signIn.accounts?.filter((a) => removals.shown(a.id)) ?? null;
  return (
    <div ref={card} className="card pad col">
      <div className="row">
        {/* Focus lands here once what held it in this card is gone. */}
        <div ref={heading} tabIndex={-1} className="eyebrow grow">
          {platform === "desktop" ? t("accounts") : t("accountsBrowser")}
        </div>
        {signIn.simulated && signIn.accounts && signIn.accounts.length > 0 && <SampleBadge show />}
      </div>
      {listed === null ? (
        <Skeleton lines={2} />
      ) : signIn.accountsFailed ? (
        <div className="row wrap s13" role="alert">
          <Chip tone="bad">{t("accountsFailed")}</Chip>
          <Button small onClick={signIn.reloadAccounts}>
            {ts("retry")}
          </Button>
        </div>
      ) : listed.length === 0 ? (
        <div className="s13 sub">{t("accountsEmpty")}</div>
      ) : (
        listed.map((a) => {
          const label = a.workspace ? `${a.user.name} · ${a.workspace.name}` : a.user.name;
          const isExcluded = allExcluded || excluded.has(a.id);
          return (
            <div key={a.id} className="row" style={{ alignItems: "flex-start" }}>
              <Avatar name={a.user.name} hue={a.server === "self-hosted" ? "orange" : undefined} />
              <div className="grow col" style={{ minWidth: 0, gap: 2 }}>
                <div style={{ fontWeight: 600 }}>{label}</div>
                <div className="small muted">
                  {a.server === "cloud" ? `${t("cloud")} · ${a.where}` : `${a.where} · ${t("selfHostedLabel")}`}
                </div>
                {isExcluded && (
                  <>
                    <div id={`${lockedNoteId}-${a.id}`} className="small muted">
                      {lockedNote}
                    </div>
                    {/* Under the note, so a narrow card keeps the text readable. */}
                    <div className="row wrap" style={{ gap: 8, marginTop: 4 }}>
                      {/* Off, not disabled: keyboard and screen reader users still reach it and hear why. */}
                      <Button
                        small
                        aria-disabled="true"
                        aria-label={t("switchTo", { account: label })}
                        aria-describedby={`${lockedNoteId}-${a.id}`}
                      >
                        {t("switch")}
                      </Button>
                      <RemoveExcludedAccount account={a} label={label} disabled={busy} removals={removals} />
                    </div>
                  </>
                )}
              </div>
              {!isExcluded && (
                <Button small disabled={busy} aria-label={t("switchTo", { account: label })} onClick={() => signIn.switchTo(a.id)}>
                  {t("switch")}
                </Button>
              )}
            </div>
          );
        })
      )}
      {/* Mounted while empty, so a removal's outcome is announced; the rows reload under it. */}
      <div className="small" aria-live="polite" aria-atomic="true">
        {removals.said}
      </div>
      {signIn.status !== "unavailable" && <div className="small muted">{t("accountsNote")}</div>}
    </div>
  );
}

export function HelpCard() {
  const t = useT(loginMessages);
  const { platform } = useRuntime();
  return (
    <div className="card pad col s13" style={{ gap: 6 }}>
      <b>{t("helpTitle")}</b>
      <div className="sub">{t("helpBody")}</div>
      {platform !== "desktop" && <div className="small muted">{t("webPresetExplain")}</div>}
    </div>
  );
}
