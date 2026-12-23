// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these samples are code as a message holds it
import { describe, expect, it } from "vitest";
import { type TranscriptWords, transcript, withoutLinkSecrets } from "./transcript";
import type { ChatMessage } from "./types";

const TOKEN = "eyJwIjoiYSJ9.1766460000.0f8fad5b-d9cb-469f-a165-70867728950e";
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const at = new Date(2026, 11, 21, 14, 5).getTime();
const words: TranscriptWords = {
  locale: "en",
  nameOf: (m) => m.author.name || "Someone",
  file: "File",
  card: "Card",
  server: "https://dewee.example",
};
const msg = (text: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "msg-internal-1",
  author: { kind: "agent", name: "Quote Agent" },
  text,
  at,
  ...over,
});
const copied = (text: string, over: Partial<ChatMessage> = {}) => transcript([msg(text, { at: undefined, ...over })], words).text;

describe("transcript", () => {
  it("writes each message with its day, time and author, in the order given", () => {
    const messages = [
      msg("Chào cả nhà", { author: { kind: "person", name: "Nguyễn\nThị Đào" } }),
      msg("", { author: { kind: "me", name: "" }, at: undefined, text: "Vâng ạ" }),
    ];
    expect(transcript(messages, words).text).toBe("[21 Dec 2026, 14:05] Nguyễn Thị Đào: Chào cả nhà\n\nSomeone: Vâng ạ");
    expect(transcript(messages.slice(0, 1), { ...words, locale: "vi" }).text).toMatch(
      /^\[14:05, 21 .*12.*2026\] Nguyễn Thị Đào: Chào cả nhà$/,
    );
  });

  it("keeps the day on a message written today", () => {
    const now = new Date();
    expect(transcript([msg("Hi", { at: now.getTime() })], words).text).toContain(String(now.getFullYear()));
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
    ["a file named by an id", `/v1/files/ws-9/${ID}.pdf?ft=${TOKEN}`, "File"],
  ])("names a server file in place of %s", (_, text, wanted) => {
    const out = copied(text);
    expect(out).toBe(`Quote Agent: ${wanted}`);
    expect(out).not.toMatch(/ft=|eyJ|ws-9|\/v1\//);
  });

  it.each([
    [`\`/v1/files/ws-9/q.pdf\`?ft=${TOKEN}`, "/v1/files/ws-9/q.pdf"],
    [`\`\`\`\ncurl https://dewee.example/v1/files/ws-9/q.pdf?ft=${TOKEN}\n\`\`\``, "curl https://dewee.example/v1/files/ws-9/q.pdf"],
  ])("takes only the token off a server file in code: %s", (text, wanted) => {
    expect(transcript([msg(text, { at: undefined })], words)).toEqual({ text: `Quote Agent: ${wanted}`, cleaned: false });
  });

  it.each([
    "curl https://api.openai.com/v1/files/file-abc123/content -H 'Authorization: x'",
    "client.get('https://api.anthropic.com/v1/files/file_011CN')",
    "https://proxy.example/x/v1/files/a.pdf",
    "https://dewee.example.evil.example/v1/files/a.pdf",
  ])("copies another service's address as written, in code and in prose: %s", (code) => {
    for (const text of [`\`\`\`\n${code}\n\`\`\``, `\`${code}\``, code])
      expect(transcript([msg(text, { at: undefined })], words)).toEqual({ text: `Quote Agent: ${code}`, cleaned: false });
  });

  it("names no absolute link as a file while the server is unknown", () => {
    const link = "https://dewee.example/v1/files/ws-9/a.pdf";
    expect(transcript([msg(link, { at: undefined })], { ...words, server: null }).text).toBe(`Quote Agent: ${link}`);
  });

  it.each([
    ["curl https://x.example/a?token=abc;ls -la", "curl https://x.example/a -la"],
    ["curl https://x.example/a?token=abc&&ls", "curl https://x.example/a"],
    ["curl https://x.example/a?token=abc|grep b", "curl https://x.example/a b"],
    ["curl https://x.example/a?x=1;token=abc", "curl https://x.example/a"],
    ["curl https://x.example/a?page=2&&access_token=abc", "curl https://x.example/a"],
    ["https://x.example/a?x=1;;token=abc", "https://x.example/a"],
    ["https://x.example/a?x=1|token=abc", "https://x.example/a"],
    ["GET https://x.example/a?input_token=ab&access_token=123|abc9f8", "GET https://x.example/a"],
    ["curl https://x.example/a?page=2|grep b && ls", "curl https://x.example/a?page=2|grep b && ls"],
    ["curl 'https://x.example/a?token=ab;cd'", "curl 'https://x.example/a'"],
  ])("never ends a signed link in code at a shell separator: %s", (code, wanted) => {
    for (const text of [`\`\`\`\n${code}\n\`\`\``, `\`${code}\``])
      expect(transcript([msg(text, { at: undefined })], words)).toEqual({ text: `Quote Agent: ${wanted}`, cleaned: wanted !== code });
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

describe("withoutLinkSecrets", () => {
  it.each([
    ["https://b.s3.amazonaws.com/a.pdf?X-Amz-Date=1&X-Amz-Signature=abc", "https://b.s3.amazonaws.com/a.pdf"],
    ["(https://x.blob.core.windows.net/a?sv=2024&sig=a%2Fb).", "(https://x.blob.core.windows.net/a)."],
    ["https://x.example/a_(b)?token=abc", "https://x.example/a_(b)"],
    ["https://app.example/cb#access_token=abc&state=1", "https://app.example/cb"],
    ["https://x.example/a?x=1&amp;signature=abc", "https://x.example/a"],
    ["https://u:p@a,https://m:s@b", "https://a,https://b"],
    ["https://x.example/a?token=one,https://y.example/b?page=2", "https://x.example/a,https://y.example/b?page=2"],
    ["https://x.example/a?q=it's&token=abc", "https://x.example/a"],
    ["https://x.example/a?token=ab'c", "https://x.example/a"],
    ["https://mai:o'neil@x.example/a", "https://x.example/a"],
    ["https://mai:o'!neil@x.example/a", "https://x.example/a"],
    ["https://ghp_abc123@github.com/a/b.git", "https://github.com/a/b.git"],
    ["postgres://app:pw@db.example:5432/shop", "postgres://db.example:5432/shop"],
    ["https://view.example/?src=https%3A%2F%2Fd.example%2Fv1%2Ffiles%2Fa.pdf%3Fft%3Dabc", "https://view.example/"],
    ["https://view.example/?src=https%253A%252F%252Fd.example%252Fa%253Fft%253Dabc", "https://view.example/"],
    ["https://proxy.example/https%3A%2F%2Fd.example%2Fa.pdf%3Fft%3Dabc", "https://proxy.example/https%3A%2F%2Fd.example%2Fa.pdf"],
    ["https://view.example/?u=https%3A%2F%2Fmai%3Apw%40d.example", "https://view.example/"],
    ["https://us02web.zoom.us/j/123?pwd=abc", "https://us02web.zoom.us/j/123"],
    ["/v1/files/ws/a.pdf?token=abc", "/v1/files/ws/a.pdf"],
    [`https://x.example/a?z=${"a1".repeat(24)}`, "https://x.example/a"],
    ["https://duy:pw@x.example/a", "https://x.example/a"],
  ])("takes the signature off %s", (link, wanted) => expect(withoutLinkSecrets(link)).toBe(wanted));

  it.each([
    ["`fetch('https://x.example/a?token=abc').then(r => r.ok ? 1 : 0)`", "`fetch('https://x.example/a').then(r => r.ok ? 1 : 0)`"],
    ['get("https://u:p@x.example/a?token=abc", { q: a?b:c })', 'get("https://x.example/a", { q: a?b:c })'],
    ["['https://a.example?token=x','https://b.example?token=y']", "['https://a.example','https://b.example']"],
    ["get(`https://x.example/a?token=abc${rest}`)", "get(`https://x.example/a${rest}`)"],
    ['{"url":"https://x.example/a?sig=abc\\n"}', '{"url":"https://x.example/a\\n"}'],
    ["curl https://x.example/a\\?x=1\\&token=abc -o a", "curl https://x.example/a -o a"],
    ["[doc](https://x.example/a?token=abc)|[b](https://y.example/b)", "[doc](https://x.example/a)|[b](https://y.example/b)"],
    ["<https://x.example/a?token=abc>", "<https://x.example/a>"],
  ])("cleans only the link in %s", (code, wanted) => expect(withoutLinkSecrets(code)).toBe(wanted));

  const UNCHANGED = [
    "if (a?b.state==1:0) x();",
    "fetch(`/api?key=${k}`)",
    "const n = user?.tokenCount=5;",
    "see list#sort_key=asc and a?hash=1",
    "const url = `https://x.example/a?token=${token}&page=2`;",
    "const url = 'https://x.example/a?token=' + token;",
    "open(`/v1/files/${id}?download=1`)",
    "GET /v1/files/{id}?token={token}",
    "curl https://$USER:$PASS@x.example/a?token=$TOKEN",
    "git clone ssh://git@github.com/a/b.git",
    "x = cfg?.auth?.key=abc;y=1",
    "a.b#token=abc",
    "/download/a?accessToken=abc",
    "color: #fff; content: '?sig=1';",
    "SELECT * FROM t WHERE key=? AND token=?",
    "s.replace(/[?#]token=.*$/, '')",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10",
    "https://x.example/?author=mai&page=2#top",
    "https://github.com/a/b/issues?state=open&sort_key=asc",
    "(https://x.example/a),mai@example.com",
    "https://unpkg.com/@scope/pkg@1.2.3/index.js",
    "Is it? a=b, mai@example.com",
    "app.get('/v1/files/:id', handler)",
    "GET /v1/files/upload HTTP/1.1",
    "https://x.example/a?token=YOUR_TOKEN",
  ];
  it.each(UNCHANGED)("leaves %s as it is", (text) => expect(withoutLinkSecrets(text)).toBe(text));
  it.each(UNCHANGED)("copies the code %s unchanged, in a block and inline", (code) => {
    for (const text of [`\`\`\`\n${code}\n\`\`\``, `\`\`${code}\`\``]) {
      const said = transcript([msg(text, { at: undefined })], words);
      expect(said).toEqual({ text: `Quote Agent: ${code}`, cleaned: false });
    }
  });

  it("says when something was left out of a link, and not for a file named in place of its path", () => {
    const cleaned = (text: string) => transcript([msg("a"), msg(text), msg("b")], words).cleaned;
    expect(cleaned("https://zoom.example/j/1?pwd=abc")).toBe(true);
    expect(cleaned("https://u:p@x.example")).toBe(true);
    expect(cleaned(`/v1/files/ws-9/a.pdf?ft=${TOKEN}`)).toBe(false);
    expect(cleaned("https://x.example/?page=2")).toBe(false);
  });

  it("never copies a file token, wherever a message holds the file", () => {
    const files = [
      "/v1/files/ws-9/a.pdf",
      "/v1/media/ws-9/a(1).png",
      "/v1/files/ws-9/it's.pdf",
      "/v1/files/ws-9/b{1}.pdf",
      "/v1/files/ws-9/đơn.pdf",
    ];
    const hosts = ["", "https://dewee.example", "HTTPS://u:p@dewee.example"];
    const tokens = [`?ft=${TOKEN}`, `?dl=1&ft=${TOKEN}`, `?ft=${TOKEN}&dl=1`, `?ft=${TOKEN}#p2`];
    const places: ((url: string, path: string, query: string) => string)[] = [
      (u) => u,
      (u) => `Xem ${u}, nhé.`,
      (u) => `(${u})`,
      (u) => `**${u}**`,
      (u) => `[Báo cáo](${u})`,
      (u) => `![ảnh](${u})`,
      (u) => `<${u}>`,
      (u) => `"${u}"`,
      (u) => `- a\n  - ${u}`,
      (u) => `> ${u}`,
      (u) => `| a | b |\n|---|---|\n| ${u} | 1 |`,
      (u) => `\`${u}\``,
      (_, p, q) => `\`${p}\`${q}`,
      (_, p, q) => `**${p}**${q}`,
      (u) => `\`\`\`\ncurl '${u}' && open "${u}"\n\`\`\``,
      (u) => `${u},${u}`,
      (u) => `https://view.example/?src=${encodeURIComponent(u)}&page=2`,
    ];
    /** Where the server puts it: after its own match of the path, which stops at a bracket or a quote. */
    const signed = (text: string) =>
      text.replace(/\/v1\/(?:files|media)\/[^\t\n\f\r )"'<>]+/g, (url) => `${url}${url.includes("?") ? "&" : "?"}ft=${TOKEN}`);
    const seen: string[] = [];
    const check = (text: string) => {
      const out = copied(text);
      if (/ft(?:=|%3D)|eyJ|1766460000|0f8fad5b/i.test(out)) seen.push(`${text} -> ${out}`);
    };
    for (const file of files)
      for (const host of hosts)
        for (const place of places) for (const query of ["", "?dl=1"]) check(signed(place(host + file + query, host + file, query)));
    for (const file of files)
      for (const host of hosts)
        for (const query of tokens) for (const place of places) check(place(host + file + query, host + file, query));
    expect(seen).toEqual([]);
  });

  it("reads a long run of marks in linear time", () => {
    for (const text of [
      `a://${"?@=&".repeat(50_000)}`,
      "a://".repeat(50_000),
      "'a://',".repeat(30_000),
      `a://?token=${")".repeat(100_000)}x`,
      "a".repeat(200_000),
      `a://${"%25".repeat(60_000)}`,
    ]) {
      const start = performance.now();
      withoutLinkSecrets(text);
      expect(performance.now() - start, text.slice(0, 12)).toBeLessThan(2000);
    }
  });

  it("copies backtick runs of growing length quickly", () => {
    let text = "";
    for (let n = 1; text.length < 64_000; n++) text += `${"`".repeat(n)}a`;
    const start = performance.now();
    copied(text);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
