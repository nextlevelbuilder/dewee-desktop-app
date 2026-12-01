import { defineMessages } from "@dewee/core";

/** Strings for the shared read helpers, used by every screen that retries a failed read. */
export const readMessages = defineMessages({
  en: {
    retry: "Try again",
    retryIn: "You can try again in {s} s.",
    retryReady: "You can try again now.",
    retrying: "Trying again…",
  },
  vi: {
    retry: "Thử lại",
    retryIn: "Bạn có thể thử lại sau {s} giây.",
    retryReady: "Bạn có thể thử lại ngay.",
    retrying: "Đang thử lại…",
  },
});
