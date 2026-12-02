/**
 * What a page shows once it can no longer go on as it is (`PageStop`):
 * - Another tab of the browser signed this page's account out and another account in. That
 *   is the end of the account's session on this device: the app is taken down and replaced by
 *   one screen naming the account now signed in, with one action, continuing as it. Nothing of
 *   the previous account stays on screen, and its unsent work is discarded, so whoever uses
 *   the device next sees none of it.
 * - The BFF was updated past this page: a notice over the app with one action, reload.
 * Rendered outside the app's runtime, so the locale is passed in.
 */
import { endAccountOnDevice, type SignedInAccount } from "@dewee/app-core";
import { type Catalog, type Locale, translate } from "@dewee/core";
import { Button, StateNotice } from "@dewee/ui";
import { type ReactNode, useEffect, useSyncExternalStore } from "react";
import type { BffSignInAdapter, PageStop } from "./bff-sign-in-adapter";

type Key = "title" | "titleUnnamed" | "body" | "continue" | "continueUnnamed" | "outdatedTitle" | "outdatedBody" | "reload";

export const pageStopMessages: Catalog<Key> = {
  en: {
    title: "You're now signed in as {name} in another tab",
    titleUnnamed: "You're now signed in with another account in another tab",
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

/** Ends the previous account on this device once, after the app has been taken down. */
function EndAccount({ account, end }: { account: SignedInAccount; end: (account: SignedInAccount) => void }) {
  useEffect(() => end(account), [account, end]);
  return null;
}

/**
 * Renders `children` (the app) while the page can go on. Once the account changed, only the
 * full-screen notice is rendered, and `endAccount` runs for the previous account.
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
  if (stop?.reason === "account-changed") {
    const copy = describePageStop(stop, locale);
    return (
      <div className="shell">
        <div className="body">
          <main className="main" style={{ padding: 28 }} aria-label={copy.title}>
            <StateNotice
              tone="warn"
              title={copy.title}
              body={copy.body}
              action={
                <Button variant="primary" onClick={() => adapter.continueAsSignedInAccount()}>
                  {copy.action}
                </Button>
              }
            />
          </main>
        </div>
        <EndAccount account={stop.from} end={endAccount} />
      </div>
    );
  }
  if (stop?.reason !== "client-outdated") return children;
  const copy = describePageStop(stop, locale);
  return (
    <>
      {children}
      <div
        style={{
          position: "fixed",
          insetInline: 12,
          top: 12,
          zIndex: 50,
          display: "flex",
          justifyContent: "center",
          pointerEvents: "none",
        }}
      >
        <div style={{ pointerEvents: "auto", width: "100%", maxWidth: 560 }}>
          <StateNotice
            tone="warn"
            title={copy.title}
            body={copy.body}
            action={
              <Button variant="primary" onClick={() => adapter.reloadPage()}>
                {copy.action}
              </Button>
            }
          />
        </div>
      </div>
    </>
  );
}
