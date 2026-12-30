import { defineMessages } from "@dewee/core";

/** What a `dewee://` link says when it can't simply open. */
export const deepLinkMessages = defineMessages({
  en: {
    otherTitle: "Open a link in another workspace?",
    otherBody: "This link points to a conversation in {name}. Switch to that workspace to see it.",
    switch: "Switch workspace",
    cancel: "Not now",
    unavailableTitle: "This link isn’t available",
    unavailableBody: "The message or room is unavailable to you. Ask whoever sent the link to check your access.",
    close: "Close",
  },
  vi: {
    otherTitle: "Mở liên kết ở không gian làm việc khác?",
    otherBody: "Liên kết này trỏ tới một cuộc trò chuyện trong {name}. Chuyển sang không gian đó để xem.",
    switch: "Chuyển không gian",
    cancel: "Để sau",
    unavailableTitle: "Liên kết này không dùng được",
    unavailableBody: "Bạn không xem được tin nhắn hoặc phòng này. Hãy nhờ người gửi liên kết kiểm tra quyền của bạn.",
    close: "Đóng",
  },
});
