import { defineMessages } from "@dewee/core";

/** Strings for the mini-app panel host in a room. */
export const panelHostMessages = defineMessages({
  en: {
    frameTitle: "{name} mini-app",
    aboutApp: "About this app",
    loading: "Opening {name}…",
    loadErrorTitle: "Couldn't open {name}",
    loadErrorBody: "The app's view didn't load. Nothing was changed.",
    retry: "Try again",
    desktopOffTitle: "Mini-app panels are off in the desktop app",
    desktopOffBody: "The desktop app keeps mini-app views switched off until their isolation passes a security review on every platform.",
    stoppedTitle: "{name} stopped",
    stoppedNavigated: "It tried to leave its own page, so Dewee closed it. Nothing was changed.",
    stoppedTimeout: "It didn't start in time, so Dewee closed it. Nothing was changed.",
    reopen: "Reopen",
    notHereTitle: "{name} isn't available here",
    notInstalledBody: "It isn't installed in this workspace. Install it from its page, then open it again.",
    serverAppBody: "Apps from connected MCP servers can't open as a panel yet.",
  },
  vi: {
    frameTitle: "Mini-app {name}",
    aboutApp: "Về app này",
    loading: "Đang mở {name}…",
    loadErrorTitle: "Không mở được {name}",
    loadErrorBody: "Giao diện của app chưa tải được. Chưa có gì bị thay đổi.",
    retry: "Thử lại",
    desktopOffTitle: "Bảng mini-app đang tắt trong ứng dụng desktop",
    desktopOffBody: "Ứng dụng desktop tạm tắt giao diện mini-app cho đến khi cơ chế cô lập vượt qua đánh giá bảo mật trên mọi nền tảng.",
    stoppedTitle: "{name} đã dừng",
    stoppedNavigated: "App cố rời khỏi trang của chính nó nên Dewee đã đóng app. Chưa có gì bị thay đổi.",
    stoppedTimeout: "App không khởi động kịp nên Dewee đã đóng app. Chưa có gì bị thay đổi.",
    reopen: "Mở lại",
    notHereTitle: "{name} không có ở đây",
    notInstalledBody: "App chưa được cài trong workspace này. Hãy cài từ trang của app rồi mở lại.",
    serverAppBody: "App từ máy chủ MCP đã kết nối chưa mở được dạng bảng.",
  },
});
