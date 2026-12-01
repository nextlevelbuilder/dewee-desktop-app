import { defineMessages } from "@dewee/core";

export const catalogMessages = defineMessages({
  en: {
    eyebrow: "— Widget catalog",
    titleA: "Agents answer with",
    titleEm: "widgets",
    titleB: ", not walls of text.",
    sdk: "Widget SDK",
    intro:
      "Built-in widgets render instantly from typed JSON. The agent picks one, fills the props and wires actions; Dewee checks every action against permissions. Each keeps a snapshot in history and can be pinned live.",
    sample: "SAMPLE DATA",
    sampleTitle: "Sample content showing each widget type",
    snapshotVsLive: "Snapshot vs live",
    snapshotBody: "History shows what the widget said at the time, with its timestamp. A pinned widget shows current data and says so.",
    livePinned: "Live · pinned",
    snapshotAt: "Snapshot · {time}",
    unavailableTitle: "Widget samples are in preview builds",
    unavailableBody: "This build carries no sample data. Widgets appear in your rooms when an agent sends one.",
  },
  vi: {
    eyebrow: "— Danh mục widget",
    titleA: "Agent trả lời bằng",
    titleEm: "widget",
    titleB: ", không phải những đoạn chữ dài.",
    sdk: "Widget SDK",
    intro:
      "Widget có sẵn hiển thị ngay từ JSON có kiểu. Agent chọn một widget, điền dữ liệu và gắn hành động; Dewee kiểm tra mọi hành động theo quyền. Mỗi widget lưu ảnh chụp trong lịch sử và có thể ghim để xem trực tiếp.",
    sample: "DỮ LIỆU MẪU",
    sampleTitle: "Nội dung mẫu minh hoạ từng loại widget",
    snapshotVsLive: "Ảnh chụp và trực tiếp",
    snapshotBody: "Lịch sử hiển thị nội dung widget tại thời điểm đó, kèm giờ. Widget đã ghim hiển thị dữ liệu hiện tại và ghi rõ điều đó.",
    livePinned: "Trực tiếp · đã ghim",
    snapshotAt: "Ảnh chụp · {time}",
    unavailableTitle: "Widget mẫu chỉ có trong bản xem trước",
    unavailableBody: "Bản này không chứa dữ liệu mẫu. Widget sẽ hiện trong phòng khi agent gửi.",
  },
});
