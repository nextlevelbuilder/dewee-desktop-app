import { defineMessages } from "@dewee/core";

/** Strings shared by the start and system screens. */
export const startMessages = defineMessages({
  en: {
    demo: "DEMO DATA",
    demoTitle: "Sample business data for this preview",
    signInUnavailableTitle: "Sign-in isn't available in this version of the app yet",
    signInUnavailableBody:
      "This version of Dewee Desktop and Dewee Chat can't sign in yet. Nothing was sent and nothing was saved on this device.",
    retry: "Try again",
    loading: "Loading…",
    cardFailed: "This card couldn't load.",
  },
  vi: {
    demo: "DỮ LIỆU MẪU",
    demoTitle: "Dữ liệu doanh nghiệp mẫu cho bản xem trước này",
    signInUnavailableTitle: "Phiên bản ứng dụng này chưa hỗ trợ đăng nhập",
    signInUnavailableBody:
      "Phiên bản Dewee Desktop và Dewee Chat này chưa đăng nhập được. Chưa có gì được gửi đi và không có gì được lưu trên thiết bị này.",
    retry: "Thử lại",
    loading: "Đang tải…",
    cardFailed: "Không tải được thẻ này.",
  },
});
