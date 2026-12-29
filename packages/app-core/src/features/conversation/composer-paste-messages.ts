import { defineMessages } from "@dewee/core";

/** The offer to turn a long paste into a file. */
export const pasteMessages = defineMessages({
  en: {
    longPaste: "Long text pasted ({lines} lines).",
    longPasteOneLine: "Long text pasted.",
    attachSnippet: "Attach as a file",
    keepText: "Keep as text",
  },
  vi: {
    longPaste: "Bạn vừa dán một đoạn dài ({lines} dòng).",
    longPasteOneLine: "Bạn vừa dán một đoạn dài.",
    attachSnippet: "Đính kèm thành tệp",
    keepText: "Giữ nguyên chữ",
  },
});
