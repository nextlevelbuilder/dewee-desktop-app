import { defineMessages } from "@dewee/core";

/** Strings shared by the start and system screens. */
export const startMessages = defineMessages({
  en: {
    demo: "DEMO DATA",
    demoTitle: "Sample business data for this preview",
    signInUnavailableTitle: "Sign-in for this app is not available on this server yet",
    signInUnavailableBody:
      "Your Dewee server does not offer sign-in for Dewee Desktop and Dewee Chat yet. Nothing was sent and nothing was saved on this device.",
    retry: "Try again",
    loading: "Loading…",
    cardFailed: "This card couldn't load.",
  },
  vi: {
    demo: "DỮ LIỆU MẪU",
    demoTitle: "Dữ liệu doanh nghiệp mẫu cho bản xem trước này",
    signInUnavailableTitle: "Máy chủ này chưa hỗ trợ đăng nhập cho ứng dụng",
    signInUnavailableBody:
      "Máy chủ Dewee của bạn chưa hỗ trợ đăng nhập cho Dewee Desktop và Dewee Chat. Chưa có gì được gửi đi và không có gì được lưu trên thiết bị này.",
    retry: "Thử lại",
    loading: "Đang tải…",
    cardFailed: "Không tải được thẻ này.",
  },
});
