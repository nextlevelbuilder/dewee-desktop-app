import { defineMessages } from "@dewee/core";

/** Strings shared by the agents, knowledge, workbench and usage screens. */
export const laneMessages = defineMessages({
  en: {
    demo: "DEMO DATA",
    demoTitle: "Sample business data for this preview",
    loading: "Loading…",
    retry: "Try again",
    errorTitle: "Couldn't load this",
    errorBody: "The server didn't answer. Your data is safe; try again in a moment.",
    unavailableTitle: "Not available on this server",
    unavailableBody: "Your Dewee server doesn't offer this yet. Nothing here is simulated.",
    signedOutTitle: "Sign in to see this",
    signedOutBody: "This page shows your workspace data after you sign in with Dewee.",
    signIn: "Sign in",
    notFoundTitle: "Not found",
    backHome: "Back to Home",
    offTitle: "Off in this build",
    notReported: "Not reported by your server",
    terminalOff: "Remote terminal is off in this build",
    workbenchOffBody:
      "Workbench ships switched off until its isolation and security gates pass. This page shows the layout only: nothing runs, and no terminal or DevBox is connected.",
  },
  vi: {
    demo: "DỮ LIỆU MẪU",
    demoTitle: "Dữ liệu doanh nghiệp mẫu cho bản xem trước này",
    loading: "Đang tải…",
    retry: "Thử lại",
    errorTitle: "Không tải được",
    errorBody: "Máy chủ chưa phản hồi. Dữ liệu của bạn vẫn an toàn; hãy thử lại sau giây lát.",
    unavailableTitle: "Máy chủ chưa hỗ trợ",
    unavailableBody: "Máy chủ Dewee của bạn chưa cung cấp tính năng này. Không có gì ở đây bị giả lập.",
    signedOutTitle: "Đăng nhập để xem",
    signedOutBody: "Trang này hiển thị dữ liệu workspace của bạn sau khi đăng nhập bằng Dewee.",
    signIn: "Đăng nhập",
    notFoundTitle: "Không tìm thấy",
    backHome: "Về Trang chủ",
    offTitle: "Đang tắt trong bản này",
    notReported: "Máy chủ chưa báo số liệu này",
    terminalOff: "Terminal từ xa đang tắt trong bản này",
    workbenchOffBody:
      "Workbench được tắt cho đến khi vượt qua các cổng kiểm tra cô lập và bảo mật. Trang này chỉ hiển thị bố cục: không có gì chạy, không có terminal hay DevBox nào được kết nối.",
  },
});
