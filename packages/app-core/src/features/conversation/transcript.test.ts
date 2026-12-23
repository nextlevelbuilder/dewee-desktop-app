import { describe, expect, it } from "vitest";
import { type TranscriptWords, transcript, withoutSignedLinks } from "./transcript";
import type { ChatMessage } from "./types";

const TOKEN = "eyJwIjoiYSJ9.1766460000.0f8fad5b-d9cb-469f-a165-70867728950e";
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const at = new Date(2026, 11, 21, 14, 5).getTime();
const words: TranscriptWords = { locale: "en", nameOf: (m) => m.author.name || "Someone", file: "File", card: "Card" };
const msg = (text: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "msg-internal-1",
  author: { kind: "agent", name: "Quote Agent" },
  text,
  at,
  ...over,
});
const copied = (text: string, over: Partial<ChatMessage> = {}) => transcript([msg(text, { at: undefined, ...over })], words);

describe("transcript", () => {
  it("writes each message with its day, time and author, in the order given", () => {
    const messages = [
      msg("Chào cả nhà", { author: { kind: "person", name: "Nguyễn\nThị Đào" } }),
      msg("", { author: { kind: "me", name: "" }, at: undefined, text: "Vâng ạ" }),
    ];
    expect(transcript(messages, words)).toBe("[21 Dec 2026, 14:05] Nguyễn Thị Đào: Chào cả nhà\n\nSomeone: Vâng ạ");
    expect(transcript(messages.slice(0, 1), { ...words, locale: "vi" })).toMatch(/^\[14:05, 21 .*12.*2026\] Nguyễn Thị Đào: Chào cả nhà$/);
  });

  it("keeps the day on a message written today", () => {
    const now = new Date();
    expect(transcript([msg("Hi", { at: now.getTime() })], words)).toContain(String(now.getFullYear()));
  });

  it("writes formatted text as plain lines", () => {
    const text =
      "## Plan\n\n**Bold** and [the doc](https://example.com/doc)\n\n1. one\n   - nested\n2. two\n\n- [x] done\n- [ ] open\n\n> said\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```js\nconst a = 1;\n```";
    expect(copied(text)).toBe(
      "Quote Agent:\nPlan\nBold and the doc\n1. one\n  - nested\n2. two\n- [x] done\n- [ ] open\n> said\nA | B\n1 | 2\nconst a = 1;",
    );
  });

  it.each([
    ["a bare path", `See /v1/files/ws-9/bao-cao.pdf?ft=${TOKEN} today`, "See bao-cao.pdf today"],
    ["a path that ends a sentence", "See /v1/files/ws-9/bao-cao.pdf.", "See bao-cao.pdf."],
    ["an absolute link", `https://dewee.example/v1/media/ws-9/a.png?ft=${TOKEN}&dl=1`, "a.png"],
    ["a labelled link", `[Báo cáo](/v1/files/ws-9/bao-cao.pdf?ft=${TOKEN})`, "Báo cáo"],
    ["a link labelled by its path", `[/v1/files/ws-9/q.pdf](/v1/files/ws-9/q.pdf?ft=${TOKEN})`, "q.pdf"],
    ["inline code with the token outside it", `\`/v1/files/ws-9/q.pdf\`?ft=${TOKEN}`, "q.pdf"],
    ["a code block", `\`\`\`\ncurl https://dewee.example/v1/files/ws-9/q.pdf?ft=${TOKEN}\n\`\`\``, "curl q.pdf"],
    ["a file named by an id", `/v1/files/ws-9/${ID}.pdf?ft=${TOKEN}`, "File"],
  ])("names a server file in place of %s", (_, text, wanted) => {
    const out = copied(text);
    expect(out).toBe(`Quote Agent: ${wanted}`);
    expect(out).not.toMatch(/ft=|eyJ|ws-9|\/v1\//);
  });

  it("names the files and cards a message holds, and none of their paths or ids", () => {
    const out = copied("", {
      attachments: [
        { kind: "document", name: "hồ_sơ_đã_ký.pdf", path: "/v1/files/ws-9/x.pdf" },
        { kind: "image", name: `${ID}.png`, path: `/v1/files/ws-9/${ID}.png` },
      ],
      widget: { kind: "task", taskId: "task-77", title: "Đặt hàng", steps: [{ label: "Gửi báo giá", status: "done" }], traceId: "trace-5" },
      runId: "run-123",
      thread: { id: "thread-8", count: 2 },
    });
    expect(out).toBe("Quote Agent:\n[hồ_sơ_đã_ký.pdf]\n[File]\nĐặt hàng\nGửi báo giá");
    expect(copied("", { setupCard: { id: ID, sessionKey: "agent:x:key", supported: false } })).toBe("Quote Agent: [Card]");
  });
});

describe("withoutSignedLinks", () => {
  it.each([
    ["https://b.s3.amazonaws.com/a.pdf?X-Amz-Date=1&X-Amz-Signature=abc", "https://b.s3.amazonaws.com/a.pdf"],
    ["(https://x.blob.core.windows.net/a?sv=2024&sig=a%2Fb).", "(https://x.blob.core.windows.net/a)."],
    ["https://x.example/a_(b)?token=abc", "https://x.example/a_(b)"],
    ["https://app.example/cb#access_token=abc&state=1", "https://app.example/cb"],
    ["https://x.example/a?x=1&amp;signature=abc", "https://x.example/a"],
    ["/download/a?accessToken=abc", "/download/a"],
    [`https://x.example/a?z=${"a1".repeat(24)}`, "https://x.example/a"],
    ["https://duy:pw@x.example/a", "https://x.example/a"],
  ])("takes the signature off %s", (link, wanted) => expect(withoutSignedLinks(link)).toBe(wanted));

  it.each(["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10", "https://x.example/?author=mai&page=2#top", "Is it? a=b, mai@example.com"])(
    "leaves %s as it is",
    (text) => expect(withoutSignedLinks(text)).toBe(text),
  );

  it("reads a long run of marks in linear time", () => {
    const text = `://${"?@=&".repeat(50_000)}`;
    const start = performance.now();
    withoutSignedLinks(text);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
