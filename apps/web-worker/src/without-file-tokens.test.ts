import { describe, expect, it } from "vitest";
import { withoutTokensJson, withoutTokensStream } from "./without-file-tokens";

const TOKEN = "a_B-9.1767225600.0b7c1f0e-7f4a";

/** A stream that delivers `parts` as separate chunks, each split where the caller chose. */
function chunked(parts: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(p);
      controller.close();
    },
  });
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe("taking file tokens off a chat answer", () => {
  it("cleans every string at any depth and leaves the rest as written, a number past 2^53 included", () => {
    const json = `{"a":["/v1/files/x.pdf?ft=${TOKEN}",9007199254740993,null,{"b":"see /v1/media/y.png?w=2&ft=${TOKEN}"}],"c":true}`;
    expect(withoutTokensJson(json)).toBe('{"a":["/v1/files/x.pdf",9007199254740993,null,{"b":"see /v1/media/y.png?w=2"}],"c":true}');
  });

  it("keeps an escaped backslash before u0026 as written", () => {
    const json = `{"a":"C:\\\\u0026 /v1/files/x.pdf?ft=${TOKEN}"}`;
    expect(withoutTokensJson(json)).toBe('{"a":"C:\\\\u0026 /v1/files/x.pdf"}');
  });

  it("finds a token the server's JSON writes after an escaped ampersand", () => {
    const json = `{"content":"/v1/files/x.pdf?dl=1\\u0026ft=${TOKEN}"}`;
    expect(withoutTokensJson(json)).toBe('{"content":"/v1/files/x.pdf?dl=1"}');
  });

  it("leaves an answer without a token byte for byte, and cleans text that is not JSON as text", () => {
    const json = '{"content":"no files \\u003c here"}';
    expect(withoutTokensJson(json)).toBe(json);
    expect(withoutTokensJson(`not json /v1/files/x.pdf?ft=${TOKEN}`)).toBe("not json /v1/files/x.pdf");
  });

  it("cleans a stream whose token and characters are split across chunks, keeping each line's end", async () => {
    const frame = `event: message.completed\r\ndata: {"message":{"content":"Đây: /v1/files/hồ-sơ.pdf?ft=${TOKEN}"}}\r\n\r\n: ping\n`;
    const bytes = new TextEncoder().encode(frame);
    // Cut inside the token and inside a multi-byte character.
    const cutToken = new TextEncoder().encode(frame.slice(0, frame.indexOf("ft=") + 5)).length;
    const cutChar = new TextEncoder().encode(frame.slice(0, frame.indexOf("ồ"))).length + 1;
    const [first, second] = [Math.min(cutToken, cutChar), Math.max(cutToken, cutChar)];
    const out = await text(withoutTokensStream(chunked([bytes.slice(0, first), bytes.slice(first, second), bytes.slice(second)])));
    expect(out).not.toContain("ft=");
    expect(out).toBe('event: message.completed\r\ndata: {"message":{"content":"Đây: /v1/files/hồ-sơ.pdf"}}\r\n\r\n: ping\n');
  });

  it("cleans an event whose JSON spans several data lines, after an escaped ampersand too", async () => {
    const frame = `data: {"message":\ndata: {"content":"/v1/files/x.pdf?dl=1\\u0026ft=${TOKEN}"}}\n\n`;
    const out = await text(withoutTokensStream(chunked([new TextEncoder().encode(frame)])));
    expect(out).toBe('data: {"message":\ndata: {"content":"/v1/files/x.pdf?dl=1"}}\n\n');
  });

  it("cleans a last line that has no end", async () => {
    const out = await text(withoutTokensStream(chunked([new TextEncoder().encode(`data: {"p":"/v1/files/x?ft=${TOKEN}"}`)])));
    expect(out).toBe('data: {"p":"/v1/files/x"}');
  });
});
