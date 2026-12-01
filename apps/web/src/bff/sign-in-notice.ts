/**
 * Why a browser sign-in did not finish, or why a session ended, told once on the next
 * screen. The BFF sends the reason as a fixed `sign_in` query value on its redirect to
 * `/login`; the app reads it once, removes it from the address (so reloading or sharing
 * the link does not repeat it) and shows human copy. Anything outside the allowlist is
 * ignored. A session that ends on its own (not through Sign out) adds `session_ended`.
 */
import { type Catalog, classifyError, type Locale, RpcError, translate } from "@dewee/core";
import { SIGN_IN_FAILURES, SIGN_IN_QUERY } from "@dewee/web-worker/sign-in-reasons";

/** The BFF's sign-in failure reasons (one shared list), plus the app's own `session_ended`. */
export const NOTICE_REASONS = [...SIGN_IN_FAILURES, "session_ended"] as const;
export type NoticeReason = (typeof NOTICE_REASONS)[number];

const QUERY = SIGN_IN_QUERY;

const isReason = (v: string | null): v is NoticeReason => v !== null && (NOTICE_REASONS as readonly string[]).includes(v);

export interface LocationLike {
  readonly href: string;
}

export interface HistoryLike {
  readonly state: unknown;
  replaceState(data: unknown, unused: string, url?: string): void;
}

/**
 * Reads the one-time reason from the address and removes it, keeping the router's
 * history state. Must run before the router is created, so it never sees the parameter.
 */
export function takeSignInReason(location: LocationLike, history: HistoryLike): NoticeReason | null {
  const url = new URL(location.href);
  if (!url.searchParams.has(QUERY)) return null;
  const value = url.searchParams.get(QUERY);
  url.searchParams.delete(QUERY);
  history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return isReason(value) ? value : null;
}

/** One notice at a time; a newer reason replaces an older one. */
export class NoticeStore {
  private current: NoticeReason | null = null;
  private readonly listeners = new Set<() => void>();

  get = (): NoticeReason | null => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  show(reason: NoticeReason): void {
    this.set(reason);
  }

  dismiss(): void {
    this.set(null);
  }

  private set(next: NoticeReason | null): void {
    if (next === this.current) return;
    this.current = next;
    for (const l of this.listeners) l();
  }
}

/** The client error each reason stands for, so tone follows the shared error classification. */
const CODE: Record<NoticeReason, string | undefined> = {
  denied: "PERMISSION_DENIED",
  failed: undefined,
  expired: "UNAUTHENTICATED",
  unavailable: "UNAVAILABLE",
  rate_limited: "RATE_LIMITED",
  superseded: "UNAUTHENTICATED",
  session_ended: "UNAUTHENTICATED",
};

type Key = `${NoticeReason}Title` | `${NoticeReason}Body` | "dismiss";

export const noticeMessages: Catalog<Key> = {
  en: {
    deniedTitle: "Sign-in was cancelled",
    deniedBody: "Dewee Chat didn't get permission to sign you in. Sign in again when you're ready.",
    failedTitle: "Sign-in didn't finish",
    failedBody: "Something went wrong while signing you in. Please try again.",
    expiredTitle: "Sign-in took too long",
    expiredBody: "The sign-in page was open too long, or was finished in another browser. Start again here.",
    unavailableTitle: "Sign-in is unavailable right now",
    unavailableBody: "Dewee Chat can't sign you in at the moment. Try again in a few minutes.",
    rate_limitedTitle: "Too many sign-in attempts",
    rate_limitedBody: "Wait a minute, then try again.",
    supersededTitle: "Sign-in continued in another tab",
    supersededBody:
      "You started signing in again in another tab, and that sign-in is the one that counts. Switch to that tab, or reload this page once it's done.",
    session_endedTitle: "Please sign in again",
    session_endedBody: "Your sign-in ended, for example after a network problem. Sign in again and you'll return to where you were.",
    dismiss: "Dismiss",
  },
  vi: {
    deniedTitle: "Đã huỷ đăng nhập",
    deniedBody: "Dewee Chat chưa được cho phép đăng nhập cho bạn. Hãy đăng nhập lại khi bạn sẵn sàng.",
    failedTitle: "Chưa đăng nhập xong",
    failedBody: "Đã có lỗi khi đăng nhập. Vui lòng thử lại.",
    expiredTitle: "Đăng nhập quá lâu",
    expiredBody: "Trang đăng nhập đã mở quá lâu hoặc được hoàn tất ở trình duyệt khác. Hãy bắt đầu lại tại đây.",
    unavailableTitle: "Hiện chưa thể đăng nhập",
    unavailableBody: "Dewee Chat tạm thời chưa đăng nhập được. Hãy thử lại sau vài phút.",
    rate_limitedTitle: "Thử đăng nhập quá nhiều lần",
    rate_limitedBody: "Hãy chờ một phút rồi thử lại.",
    supersededTitle: "Đăng nhập đã tiếp tục ở thẻ khác",
    supersededBody:
      "Bạn đã bắt đầu đăng nhập lại ở một thẻ khác, và lần đăng nhập đó mới được dùng. Hãy chuyển sang thẻ đó, hoặc tải lại trang này khi đã xong.",
    session_endedTitle: "Vui lòng đăng nhập lại",
    session_endedBody: "Phiên đăng nhập đã kết thúc, ví dụ sau sự cố mạng. Đăng nhập lại và bạn sẽ quay về đúng chỗ đang dùng.",
    dismiss: "Đóng",
  },
};

export interface NoticeCopy {
  title: string;
  body: string;
  tone: "warn" | "bad";
}

export function describeNotice(reason: NoticeReason, locale: Locale): NoticeCopy {
  const code = CODE[reason];
  const { kind } = classifyError(code ? new RpcError({ code, message: "" }) : new Error(reason));
  return {
    title: translate(noticeMessages, locale, `${reason}Title`),
    body: translate(noticeMessages, locale, `${reason}Body`),
    // Only an unexplained failure is shown as an error; the rest are expected outcomes with a next step.
    tone: kind === "unknown" ? "bad" : "warn",
  };
}
