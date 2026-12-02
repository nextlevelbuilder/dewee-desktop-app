/**
 * What a page shows once it can no longer go on as it is (`PageStop`):
 * - Another tab of the browser signed this page's account out and another account in. That
 *   is the end of the account's session on this device: the app is taken down and replaced by
 *   one screen naming the account now signed in, with one action, continuing as it. Focus
 *   moves to the screen's heading, so a screen reader says what happened. Nothing of the
 *   previous account stays on screen, and its unsent work is discarded.
 * - The BFF was updated past this page: a notice over the app with one action, reload. The
 *   app stays mounted as it was under it (its account has not changed).
 * Rendered outside the app's runtime, so the locale is passed in.
 */
import { endAccountOnDevice, type SignedInAccount } from "@dewee/app-core";
import { type Catalog, type Locale, translate } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useSyncExternalStore } from "react";
import type { BffSignInAdapter, PageStop } from "./bff-sign-in-adapter";
import "./page-stop.css";

type Key = "title" | "titleUnnamed" | "body" | "continue" | "continueUnnamed" | "outdatedTitle" | "outdatedBody" | "reload";

export const pageStopMessages: Catalog<Key> = {
  en: {
    title: "You're now signed in as {name} in another tab",
    titleUnnamed: "Another tab is now signed in with a different account",
    body: "Unsent messages from the previous account were not kept.",
    continue: "Continue as {name}",
    continueUnnamed: "Continue with that account",
    outdatedTitle: "Dewee Chat was updated",
    outdatedBody: "Reload to continue.",
    reload: "Reload",
  },
  vi: {
    title: "Bạn đang đăng nhập bằng {name} ở một thẻ khác",
    titleUnnamed: "Bạn đang đăng nhập bằng một tài khoản khác ở một thẻ khác",
    body: "Tin nhắn chưa gửi của tài khoản trước không được giữ lại.",
    continue: "Tiếp tục với {name}",
    continueUnnamed: "Tiếp tục với tài khoản đó",
    outdatedTitle: "Dewee Chat đã được cập nhật",
    outdatedBody: "Hãy tải lại để tiếp tục.",
    reload: "Tải lại",
  },
};

export interface PageStopCopy {
  title: string;
  body: string;
  action: string;
}

export function describePageStop(stop: PageStop, locale: Locale): PageStopCopy {
  const t = (key: Key, name?: string | null) => translate(pageStopMessages, locale, key, name ? { name } : undefined);
  if (stop.reason === "client-outdated") return { title: t("outdatedTitle"), body: t("outdatedBody"), action: t("reload") };
  return {
    title: stop.to ? t("title", stop.to) : t("titleUnnamed"),
    body: t("body"),
    action: stop.to ? t("continue", stop.to) : t("continueUnnamed"),
  };
}

type Source = Pick<BffSignInAdapter, "stopped" | "onStopped" | "continueAsSignedInAccount" | "reloadPage">;

const OUT_OF_FLOW: CSSProperties = { position: "fixed", top: 0, left: 0 };

/**
 * Ends the previous account on this device once, after the app has been taken down. The
 * effect may run again for the same account (React's development double run), which ends
 * nothing twice.
 */
function EndAccount({ account, end }: { account: SignedInAccount; end: (account: SignedInAccount) => void }) {
  const ended = useRef<SignedInAccount | null>(null);
  useEffect(() => {
    if (ended.current === account) return;
    ended.current = account;
    end(account);
  }, [account, end]);
  return null;
}

/** The one screen left once the account changed: what happened, and the one way on. */
function AccountEnded({ copy, onContinue }: { copy: PageStopCopy; onContinue: () => void }) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  // The page changed under whoever was using it; the element they were in is gone. The page
  // moved focus, not the person, so the browser is asked not to show it as keyboard focus.
  useEffect(() => heading.current?.focus({ focusVisible: false }), []);
  return (
    <div className="shell">
      <div className="body">
        <main className="main" style={{ padding: 28 }} aria-labelledby={headingId}>
          <div className="card pad col" style={{ maxWidth: 560 }}>
            <h1 ref={heading} id={headingId} tabIndex={-1} className="h2 page-stop-heading" style={{ margin: 0 }}>
              {copy.title}
            </h1>
            <p className="sub s13" style={{ margin: 0 }}>
              {copy.body}
            </p>
            <div className="row wrap">
              <Button variant="primary" onClick={onContinue}>
                {copy.action}
              </Button>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}

/**
 * Sits below the shell's 52px top bar so workspace, account and search stay reachable, and
 * under dialog backdrops (50), the device stop lane (51) and the shell's prompts (55): a
 * dialog or Stop is never covered by it.
 */
function OutdatedBanner({ copy, onReload }: { copy: PageStopCopy; onReload: () => void }) {
  return (
    <div
      style={{
        position: "fixed",
        insetInline: 12,
        top: 64,
        zIndex: 49,
        display: "flex",
        justifyContent: "center",
        pointerEvents: "none",
      }}
    >
      {/* No live role of its own: the gate's status region announces it. */}
      <div className="card pad col" style={{ pointerEvents: "auto", width: "100%", maxWidth: 560 }}>
        <div className="row">
          <Chip tone="warn">{copy.title}</Chip>
        </div>
        <div className="sub s13">{copy.body}</div>
        <div className="row wrap">
          <Button variant="primary" onClick={onReload}>
            {copy.action}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Renders `children` (the app) while the page can go on, and keeps it mounted in the same
 * place under the outdated notice. Once the account changed, only the full-screen notice is
 * rendered, and `endAccount` runs once for the previous account.
 */
export function PageStopGate({
  adapter,
  locale,
  endAccount = endAccountOnDevice,
  children,
}: {
  adapter: Source;
  locale: Locale;
  endAccount?: (account: SignedInAccount) => void;
  children: ReactNode;
}) {
  const stop = useSyncExternalStore(adapter.onStopped, adapter.stopped, adapter.stopped);
  const copy = stop ? describePageStop(stop, locale) : null;
  return (
    <>
      {stop?.reason === "account-changed" && copy ? (
        <>
          <AccountEnded copy={copy} onContinue={() => adapter.continueAsSignedInAccount()} />
          <EndAccount account={stop.from} end={endAccount} />
        </>
      ) : (
        children
      )}
      {/*
        In the page before it has anything to say, so the outdated notice is announced when it
        appears. Fixed at the viewport's corner: in the flow it would sit below the full-height
        shell and give every page a scrollbar.
      */}
      <div role="status" aria-live="polite" className="sr" style={OUT_OF_FLOW}>
        {stop?.reason === "client-outdated" && copy ? `${copy.title}. ${copy.body}` : ""}
      </div>
      {stop?.reason === "client-outdated" && copy && <OutdatedBanner copy={copy} onReload={() => adapter.reloadPage()} />}
    </>
  );
}
