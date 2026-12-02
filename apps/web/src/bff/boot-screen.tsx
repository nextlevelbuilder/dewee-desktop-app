/**
 * What the page shows before the app mounts (a shell-shaped skeleton, or an honest
 * "can't reach Dewee Chat" or "Dewee Chat is busy" with retry), and the one-time sign-in notice shown above the
 * app. Rendered outside the app's runtime, so the locale is passed in.
 */
import { type Catalog, type Locale, translate } from "@dewee/core";
import { Button, Skeleton, StateNotice } from "@dewee/ui";
import { useSyncExternalStore } from "react";
import type { BootView } from "./boot";
import { describeNotice, type NoticeStore, noticeMessages } from "./sign-in-notice";

type Key = "loading" | "offlineTitle" | "offlineBody" | "busyTitle" | "busyBody" | "retry" | "retrying";

export const bootMessages: Catalog<Key> = {
  en: {
    loading: "Loading Dewee Chat…",
    offlineTitle: "Can't reach Dewee Chat",
    offlineBody: "Check your connection. We'll keep trying, and you'll continue where you were.",
    busyTitle: "Dewee Chat is busy",
    busyBody: "Too many requests reached Dewee Chat just now. We'll try again shortly on our own, or you can try again in a moment.",
    retry: "Try again",
    retrying: "Trying again…",
  },
  vi: {
    loading: "Đang mở Dewee Chat…",
    offlineTitle: "Chưa kết nối được Dewee Chat",
    offlineBody: "Hãy kiểm tra kết nối mạng. Ứng dụng sẽ tự thử lại và bạn sẽ tiếp tục đúng chỗ đang dùng.",
    busyTitle: "Dewee Chat đang bận",
    busyBody: "Dewee Chat vừa nhận quá nhiều yêu cầu. Ứng dụng sẽ tự thử lại sau giây lát, hoặc bạn có thể thử lại sau một chút.",
    retry: "Thử lại",
    retrying: "Đang thử lại…",
  },
};

export function BootScreen({ view, locale }: { view: Exclude<BootView, { kind: "ready" }>; locale: Locale }) {
  const t = (key: Key) => translate(bootMessages, locale, key);
  return (
    <div className="shell">
      <div className="body">
        <main className="main" style={{ padding: 28 }} aria-label={t("loading")}>
          {view.kind === "loading" ? (
            <Skeleton lines={4} />
          ) : (
            <StateNotice
              tone="warn"
              title={t(view.kind === "busy" ? "busyTitle" : "offlineTitle")}
              body={t(view.kind === "busy" ? "busyBody" : "offlineBody")}
              action={
                <Button variant="primary" disabled={view.retrying} onClick={view.retry}>
                  {view.retrying ? t("retrying") : t("retry")}
                </Button>
              }
            />
          )}
        </main>
      </div>
    </div>
  );
}

/** The current sign-in notice, shown over the app until dismissed (signing in reloads the page). */
export function SignInNoticeBanner({ store, locale }: { store: NoticeStore; locale: Locale }) {
  const reason = useSyncExternalStore(store.subscribe, store.get, store.get);
  if (!reason) return null;
  const copy = describeNotice(reason, locale);
  return (
    <div
      style={{ position: "fixed", insetInline: 12, top: 12, zIndex: 50, display: "flex", justifyContent: "center", pointerEvents: "none" }}
    >
      <div style={{ pointerEvents: "auto", width: "100%", maxWidth: 560 }}>
        <StateNotice
          tone={copy.tone}
          title={copy.title}
          body={copy.body}
          action={
            <Button small onClick={() => store.dismiss()}>
              {translate(noticeMessages, locale, "dismiss")}
            </Button>
          }
        />
      </div>
    </div>
  );
}
