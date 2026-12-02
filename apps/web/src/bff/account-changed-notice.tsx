/**
 * What a page shows once another tab of the browser signed its account out and another
 * account in: who is signed in now, and one way on, continuing as that account. The page
 * keeps its own account's screen and unsent work until then, and sends nothing more.
 * Rendered outside the app's runtime, so the locale is passed in.
 */
import { type Catalog, type Locale, translate } from "@dewee/core";
import { Button, StateNotice } from "@dewee/ui";
import { useSyncExternalStore } from "react";
import type { AccountChange, BffSignInAdapter } from "./bff-sign-in-adapter";

type Key = "title" | "titleUnnamed" | "body" | "continue" | "continueUnnamed";

export const accountChangedMessages: Catalog<Key> = {
  en: {
    title: "You're now signed in as {name} in another tab",
    titleUnnamed: "You're now signed in with another account in another tab",
    body: "This tab has stopped sending, so nothing here goes out as the other account. Copy anything you haven't sent yet before you continue.",
    continue: "Continue as {name}",
    continueUnnamed: "Continue with that account",
  },
  vi: {
    title: "Bạn đang đăng nhập bằng {name} ở một thẻ khác",
    titleUnnamed: "Bạn đang đăng nhập bằng một tài khoản khác ở một thẻ khác",
    body: "Thẻ này đã ngừng gửi, nên không có gì ở đây được gửi bằng tài khoản kia. Hãy sao chép những gì bạn chưa gửi trước khi tiếp tục.",
    continue: "Tiếp tục với {name}",
    continueUnnamed: "Tiếp tục với tài khoản đó",
  },
};

export interface AccountChangedCopy {
  title: string;
  body: string;
  action: string;
}

export function describeAccountChange(change: AccountChange, locale: Locale): AccountChangedCopy {
  const t = (key: Key) => translate(accountChangedMessages, locale, key, change.to ? { name: change.to } : undefined);
  return {
    title: t(change.to ? "title" : "titleUnnamed"),
    body: t("body"),
    action: t(change.to ? "continue" : "continueUnnamed"),
  };
}

type Source = Pick<BffSignInAdapter, "accountChange" | "onAccountChange" | "continueAsSignedInAccount">;

/** Shown over the app once the account changed; it cannot be dismissed, as this page can no longer act. */
export function AccountChangedBanner({ adapter, locale }: { adapter: Source; locale: Locale }) {
  const change = useSyncExternalStore(adapter.onAccountChange, adapter.accountChange, adapter.accountChange);
  if (!change) return null;
  const copy = describeAccountChange(change, locale);
  return (
    <div
      style={{ position: "fixed", insetInline: 12, top: 12, zIndex: 50, display: "flex", justifyContent: "center", pointerEvents: "none" }}
    >
      <div style={{ pointerEvents: "auto", width: "100%", maxWidth: 560 }}>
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
      </div>
    </div>
  );
}
