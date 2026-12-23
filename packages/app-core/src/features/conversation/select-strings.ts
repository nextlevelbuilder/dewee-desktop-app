import { defineMessages } from "@dewee/core";

/** Selecting messages to copy: the header button, each message's checkbox and the bar under the log. */
export const selectMessages = defineMessages({
  en: {
    select: "Select",
    open: "Select messages to copy",
    bar: "Selected messages",
    pick: "Select message from {who}",
    hint: "Tick the messages to copy. Shift+click ticks a range.",
    one: "1 message selected",
    count: "{n} messages selected",
    copy: "Copy",
    done: "Done",
    doneHint: "Stop selecting (Esc)",
    copiedOne: "Copied 1 message.",
    copied: "Copied {n} messages.",
    cleaned: "Some logins and access keys in links were left out. Check the text before you share it.",
    refused:
      "Nothing was copied: this device didn't allow access to the clipboard. Your selection is kept. Try again, or copy the text below.",
    text: "Text of the selected messages",
    file: "File",
    card: "Card",
  },
  vi: {
    select: "Chọn",
    open: "Chọn tin nhắn để sao chép",
    bar: "Tin nhắn đã chọn",
    pick: "Chọn tin nhắn của {who}",
    hint: "Đánh dấu các tin nhắn cần sao chép. Shift+bấm chuột để đánh dấu cả một đoạn.",
    one: "Đã chọn 1 tin nhắn",
    count: "Đã chọn {n} tin nhắn",
    copy: "Sao chép",
    done: "Xong",
    doneHint: "Dừng chọn (Esc)",
    copiedOne: "Đã sao chép 1 tin nhắn.",
    copied: "Đã sao chép {n} tin nhắn.",
    cleaned: "Một số thông tin đăng nhập và khóa truy cập trong liên kết đã được lược bỏ. Hãy xem lại nội dung trước khi chia sẻ.",
    refused:
      "Chưa sao chép được gì: thiết bị này không cho truy cập bảng nhớ tạm. Các tin nhắn đã chọn vẫn được giữ. Hãy thử lại, hoặc tự sao chép đoạn văn bản bên dưới.",
    text: "Nội dung các tin nhắn đã chọn",
    file: "Tệp",
    card: "Thẻ",
  },
});
