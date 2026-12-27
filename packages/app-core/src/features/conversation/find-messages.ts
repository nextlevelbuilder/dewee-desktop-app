import { defineMessages } from "@dewee/core";

/** Find in conversation: the header button and the bar above the log. */
export const findMessages = defineMessages({
  en: {
    find: "Find",
    open: "Find in this conversation",
    input: "Find in this conversation",
    placeholder: "Find a word or phrase",
    earlier: "Earlier match (Enter)",
    later: "Later match (Shift+Enter)",
    close: "Close find (Esc)",
    count: "{n} of {total}",
    total: "{total} found",
    none: "No matches",
    noneLoaded: "No matches in the loaded messages",
    at: "Match {n} of {total}. {name}: {text}",
    scope: "Only messages loaded here are searched.",
    scopeOlder: "Only messages loaded here are searched. To look further back, load earlier messages at the top.",
  },
  vi: {
    find: "Tìm",
    open: "Tìm trong cuộc trò chuyện này",
    input: "Tìm trong cuộc trò chuyện này",
    placeholder: "Tìm từ hoặc cụm từ",
    earlier: "Kết quả trước đó (Enter)",
    later: "Kết quả sau đó (Shift+Enter)",
    close: "Đóng tìm kiếm (Esc)",
    count: "{n}/{total}",
    total: "{total} kết quả",
    none: "Không có kết quả",
    noneLoaded: "Không có kết quả trong các tin nhắn đã tải",
    at: "Kết quả {n} trên {total}. {name}: {text}",
    scope: "Chỉ tìm trong các tin nhắn đã tải ở đây.",
    scopeOlder: "Chỉ tìm trong các tin nhắn đã tải ở đây. Để tìm xa hơn, hãy tải tin nhắn cũ hơn ở đầu cuộc trò chuyện.",
  },
});
