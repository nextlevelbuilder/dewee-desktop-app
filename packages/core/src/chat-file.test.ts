import { describe, expect, it } from "vitest";
import vectors from "../../../contracts/chat-file/path-vectors.json";
import { DEMO_CAPABILITIES } from "./capabilities";
import {
  agentFileBaseName,
  attachmentDisposition,
  chatImageType,
  DOWNLOAD_TYPE,
  deliveredFilePath,
  dispositionFileName,
  FILE_OTHER_WORKSPACE,
  fileOpenFailure,
  isAgentFilePath,
  isPassiveFileType,
  MAX_FILE_PATH,
  mayBeChatImage,
  rasterImageSize,
  rasterImageType,
  servedFileType,
  withoutFileTokens,
} from "./chat-file";
import { chatFileOpenBody, chatFileOpenOf } from "./client-relay";
import { parseCapabilityRead, resolveFeature, SERVER_ENTRIES } from "./server-capabilities";
import { ClientError, NoAnswerError, RpcError } from "./transport";

const rpc = (code: string, relayCode?: string, snake = false) =>
  new RpcError({ code, message: "", ...(relayCode ? { details: snake ? { relay_code: relayCode } : { relayCode } } : {}) });

describe("images shown in the conversation", () => {
  const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const PNG = bytes("\x89PNG\r\n\x1a\nIHDR");
  const WEBP = bytes("RIFF\x04\0\0\0WEBPVP8 ");

  it("names a raster image by how its bytes begin, and nothing else", () => {
    expect(rasterImageType(PNG)).toBe("image/png");
    expect(rasterImageType(bytes("\xff\xd8\xff\xe0"))).toBe("image/jpeg");
    expect(rasterImageType(bytes("GIF87a"))).toBe("image/gif");
    expect(rasterImageType(bytes("GIF89a"))).toBe("image/gif");
    expect(rasterImageType(WEBP)).toBe("image/webp");
    for (const other of ["", "\x89PN", "GIF88a", "RIFF\x04\0\0\0WAVE", "<svg xmlns=''/>", "<!doctype html>", "%PDF-1.7"])
      expect(rasterImageType(bytes(other)), other).toBeUndefined();
  });

  it("shows bytes only as the raster type they were served as", () => {
    expect(chatImageType("image/png", PNG)).toBe("image/png");
    expect(chatImageType("IMAGE/WebP; q=1", WEBP)).toBe("image/webp");
    expect(chatImageType("image/png", bytes("<svg onload=alert(1)>"))).toBeUndefined();
    expect(chatImageType("image/png", WEBP)).toBeUndefined();
    for (const served of ["image/svg+xml", "text/html", "application/pdf", "application/octet-stream", "", null])
      expect(chatImageType(served, PNG), String(served)).toBeUndefined();
  });

  it("asks only for files whose type, or name when no type came, is a raster image", () => {
    expect(mayBeChatImage({ name: "chart", mimeType: "image/png" })).toBe(true);
    expect(mayBeChatImage({ name: "Chart.JPG" })).toBe(true);
    expect(mayBeChatImage({ name: "chart.svg" })).toBe(false);
    // A given type wins over the name.
    expect(mayBeChatImage({ name: "chart.png", mimeType: "image/svg+xml" })).toBe(false);
    expect(mayBeChatImage({ name: "chart.png", mimeType: "text/html" })).toBe(false);
    expect(mayBeChatImage({ name: "a.pdf", mimeType: "application/pdf" })).toBe(false);
  });
});

describe("delivered file paths", () => {
  const TOKEN = "a_B-9.1767225600.0b7c1f0e-7f4a";

  it("takes the token, the rest of the query and any fragment off, then checks the path as it is", () => {
    expect(deliveredFilePath(`/v1/files/app/ws/a.pdf?ft=${TOKEN}`)).toBe("/v1/files/app/ws/a.pdf");
    expect(deliveredFilePath(`/v1/files/app/ws/a.pdf?dl=1&ft=${TOKEN}#p2`)).toBe("/v1/files/app/ws/a.pdf");
    expect(deliveredFilePath("/v1/files/app/ws/q3%20final.pdf")).toBe("/v1/files/app/ws/q3%20final.pdf");
  });

  it("encodes a name the server wrote as it is, once, so the server decodes it back to the same path", () => {
    expect(deliveredFilePath(`/v1/files/app/ws/q3 final.pdf?ft=${TOKEN}`)).toBe("/v1/files/app/ws/q3%20final.pdf");
    expect(deliveredFilePath("/v1/files/app/ws/hồ sơ.pdf")).toBe("/v1/files/app/ws/h%E1%BB%93%20s%C6%A1.pdf");
  });

  it.each([
    "/v1/media/a.png",
    "https://gw.example/v1/files/a.pdf",
    "/v1/files/a/../b.pdf",
    "/v1/files/a%2Fb.pdf",
    "/v1/files/50% off.pdf",
    "/v1/files/a\\b.pdf",
    "/v1/files/",
    "/v1/files/a\u0000.pdf",
  ])("refuses %s, never relaxing the path rule", (path) => {
    expect(deliveredFilePath(path)).toBeUndefined();
  });

  it("refuses anything that is not a string or is far too long", () => {
    expect(deliveredFilePath(undefined)).toBeUndefined();
    expect(deliveredFilePath(42)).toBeUndefined();
    expect(deliveredFilePath(`/v1/files/${"a".repeat(MAX_FILE_PATH * 4)}`)).toBeUndefined();
  });

  it("takes the token off file URLs only, keeping the rest of their query", () => {
    expect(withoutFileTokens(`see /v1/files/a.pdf?dl=1&ft=${TOKEN} and https://x.example/?ft=kept`)).toBe(
      "see /v1/files/a.pdf?dl=1 and https://x.example/?ft=kept",
    );
  });
});

describe("agent file paths", () => {
  it.each(vectors.accept)("accepts %s", (path) => {
    expect(isAgentFilePath(path)).toBe(true);
  });

  it.each(vectors.refuse)("refuses $why", ({ path }) => {
    expect(isAgentFilePath(path)).toBe(false);
  });

  it("bounds the length and refuses what is not a string or not well formed", () => {
    expect(vectors.maxLength).toBe(MAX_FILE_PATH);
    const base = "/v1/files/";
    expect(isAgentFilePath(base + "a".repeat(MAX_FILE_PATH - base.length))).toBe(true);
    expect(isAgentFilePath(base + "a".repeat(MAX_FILE_PATH - base.length + 1))).toBe(false);
    expect(isAgentFilePath(undefined)).toBe(false);
    expect(isAgentFilePath(42)).toBe(false);
    expect(isAgentFilePath("/v1/files/a\ud800.pdf")).toBe(false);
  });

  it("names a file by its decoded, safe base name", () => {
    expect(agentFileBaseName("/v1/files/app/u/report.pdf")).toBe("report.pdf");
    expect(agentFileBaseName("/v1/files/app/u/b%C3%A1o%20c%C3%A1o.pdf")).toBe("báo cáo.pdf");
    expect(agentFileBaseName("/v1/files/app/u/%E2%80%AEfdp.exe")).toBe("fdp.exe");
  });
});

describe("chat.file.open params", () => {
  it("takes the workspace, conversation and path exactly as written", () => {
    const params = chatFileOpenOf({ workspaceId: "ws1", sessionKey: "agent:a:app:direct:u", path: "/v1/files/app/u/a.pdf" });
    expect(params).toEqual({ workspaceId: "ws1", sessionKey: "agent:a:app:direct:u", path: "/v1/files/app/u/a.pdf" });
    expect(chatFileOpenBody(params)).toEqual({ session_key: "agent:a:app:direct:u", path: "/v1/files/app/u/a.pdf" });
  });

  it("refuses before any request when a part is missing or the path is not a file path", () => {
    const ok = { workspaceId: "ws1", sessionKey: "s1", path: "/v1/files/a.pdf" };
    expect(() => chatFileOpenOf({ ...ok, workspaceId: "" })).toThrow(ClientError);
    expect(() => chatFileOpenOf({ ...ok, sessionKey: undefined })).toThrow(ClientError);
    expect(() => chatFileOpenOf({ ...ok, sessionKey: "a/b" })).toThrow(ClientError);
    expect(() => chatFileOpenOf({ ...ok, path: "https://dewee.sh/v1/files/a.pdf" })).toThrow(ClientError);
    expect(() => chatFileOpenOf({ ...ok, path: " /v1/files/a.pdf" })).toThrow(ClientError);
    expect(() => chatFileOpenOf(null)).toThrow(ClientError);
  });
});

describe("served file types", () => {
  it("serves only the passive types as they are, matched exactly on the type alone", () => {
    expect(servedFileType("image/png")).toBe("image/png");
    expect(servedFileType("IMAGE/JPEG; q=1")).toBe("image/jpeg");
    expect(servedFileType("application/pdf")).toBe("application/pdf");
    expect(servedFileType("text/plain; charset=latin1")).toBe("text/plain; charset=utf-8");
    expect(servedFileType("text/csv")).toBe("text/csv; charset=utf-8");
  });

  it("serves everything else, html and svg above all, as bytes to save", () => {
    for (const type of [
      "text/html",
      "image/svg+xml",
      "application/xhtml+xml",
      "text/javascript",
      "image/png-evil",
      "text/plainx",
      "",
      null,
    ])
      expect(servedFileType(type)).toBe(DOWNLOAD_TYPE);
    expect(isPassiveFileType(DOWNLOAD_TYPE)).toBe(false);
    expect(isPassiveFileType("text/plain; charset=utf-8")).toBe(true);
  });

  it("reads the name an answer gives, made safe, and builds one that only ever saves", () => {
    expect(dispositionFileName(`attachment; filename="a.pdf"`, "x")).toBe("a.pdf");
    expect(dispositionFileName(`attachment; filename="a.pdf"; filename*=UTF-8''b%C3%A1o.pdf`, "x")).toBe("báo.pdf");
    expect(dispositionFileName(`attachment; filename="../../etc/passwd"`, "x")).toBe("passwd");
    expect(dispositionFileName(null, "fallback.txt")).toBe("fallback.txt");
    expect(attachmentDisposition('báo "x".pdf')).toBe(`attachment; filename="b_o _x_.pdf"; filename*=UTF-8''b%C3%A1o%20%22x%22.pdf`);
    expect(attachmentDisposition("a\r\nset-cookie: x")).not.toMatch(/[\r\n]/);
  });
});

describe("file open failures", () => {
  it("reads the server's reason from the relay code, on either host", () => {
    expect(fileOpenFailure(rpc("PERMISSION_DENIED", "file_forbidden"))).toBe("denied");
    expect(fileOpenFailure(rpc("NOT_FOUND", "file_not_found"))).toBe("gone");
    expect(fileOpenFailure(rpc("NOT_FOUND", "file_not_found", true))).toBe("gone");
    expect(fileOpenFailure(rpc("INVALID_REQUEST", "file_too_large"))).toBe("too-large");
    expect(fileOpenFailure(rpc("REQUEST_TOO_LARGE", "request_too_large"))).toBe("too-large");
    // The route answers a plain `not_found` while it is switched off.
    expect(fileOpenFailure(rpc("NOT_FOUND", "not_found"))).toBe("off");
    expect(fileOpenFailure(rpc("UNAVAILABLE", "client_api_unavailable"))).toBe("off");
  });

  it("tells a failure that is not the connection apart from one that is", () => {
    // The desktop host could not save or show the file on the device.
    expect(fileOpenFailure(rpc("UNAVAILABLE", "file_not_saved", true))).toBe("not-saved");
    // An answer that is not a file: a redirect or another success, on the web and the desktop.
    expect(fileOpenFailure(rpc("UNAVAILABLE", "upstream_invalid"))).toBe("unexpected");
    expect(fileOpenFailure(rpc("UNAVAILABLE", "unexpected_answer", true))).toBe("unexpected");
    expect(fileOpenFailure(new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "" }))).toBe("unexpected");
    // The app could not read the host's answer: also not the connection, so no Try again.
    const unreadable = new ClientError("unreadable-answer", { code: "UNAVAILABLE", message: "" });
    expect(fileOpenFailure(unreadable)).toBe("unexpected");
    // A copy made by spreading keeps its reason.
    expect(fileOpenFailure({ ...unreadable })).toBe("unexpected");
    // A click in a workspace the app has left, refused before any request.
    const left = new ClientError("incomplete-request", {
      code: "INVALID_REQUEST",
      message: "",
      details: { relayCode: FILE_OTHER_WORKSPACE },
    });
    expect(fileOpenFailure(left)).toBe("other-workspace");
    expect(fileOpenFailure(rpc("INVALID_REQUEST"))).toBe("invalid");
    expect(fileOpenFailure(rpc("INVALID_REQUEST", "invalid_request"))).toBe("invalid");
  });

  it("falls back on the client's error code, and reads anything else as offline", () => {
    expect(fileOpenFailure(rpc("UNAUTHENTICATED"))).toBe("sign-in");
    expect(fileOpenFailure(rpc("PERMISSION_DENIED"))).toBe("denied");
    expect(fileOpenFailure(rpc("NOT_FOUND"))).toBe("gone");
    expect(fileOpenFailure(rpc("RATE_LIMITED"))).toBe("rate-limited");
    expect(fileOpenFailure(rpc("REQUEST_TOO_LARGE"))).toBe("too-large");
    expect(fileOpenFailure(rpc("NOT_IMPLEMENTED"))).toBe("off");
    expect(fileOpenFailure(new NoAnswerError())).toBe("offline");
    expect(fileOpenFailure(rpc("UNAVAILABLE"))).toBe("offline");
    expect(fileOpenFailure(new Error("boom"))).toBe("offline");
  });
});

describe("agent files capability", () => {
  it("goes live only when the server reports chat and its files child on", () => {
    expect(SERVER_ENTRIES["agent-files"]).toEqual(["chat.files"]);
    const read = parseCapabilityRead({ features: { chat: { state: "on", children: { files: { state: "on" } } } } });
    expect(read && resolveFeature("agent-files", read).availability).toBe("live");
    expect(resolveFeature("agent-files", { chat: "on" })).toEqual({ availability: "gated", reason: "unsupported" });
    expect(resolveFeature("agent-files", { chat: "on", "chat.files": "off" })).toEqual({ availability: "gated", reason: "off" });
    expect(resolveFeature("agent-files", { chat: "off", "chat.files": "on" }).availability).toBe("gated");
  });

  it("is never shown in a demo", () => {
    expect(DEMO_CAPABILITIES["agent-files"]).toBe("gated");
  });
});

describe("own attachments capability", () => {
  it("is the chat group's own_attachments child, unavailable on a server that does not report it", () => {
    expect(SERVER_ENTRIES["own-attachments"]).toEqual(["chat.own_attachments"]);
    const read = parseCapabilityRead({ features: { chat: { state: "on", children: { own_attachments: { state: "on" } } } } });
    expect(resolveFeature("own-attachments", read ?? {}).availability).toBe("live");
    expect(resolveFeature("own-attachments", { chat: "on" })).toEqual({ availability: "gated", reason: "unsupported" });
    expect(DEMO_CAPABILITIES["own-attachments"]).toBe("gated");
  });
});

describe("the size of a raster image", () => {
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const webp = (...rest: number[]) => Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...rest]);
  const PNG = Uint8Array.from([0x89, ...ascii("PNG\r\n\x1a\n"), 0, 0, 0, 13, ...ascii("IHDR"), 0, 1, 0, 0, 0, 0, 2, 0]);
  const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xff, 0xc4, 0, 3, 9, 0xff, 0xc2, 0, 17, 8, 0x02, 0x00, 0x03, 0x00];

  it.each<[string, Uint8Array, number, number]>([
    ["PNG", PNG, 65536, 512],
    ["GIF", Uint8Array.from([...ascii("GIF89a"), 0x40, 1, 0xf0, 0]), 320, 240],
    ["JPEG, past its metadata", Uint8Array.from(JPEG), 768, 512],
    ["lossy WebP", webp(...ascii("VP8 "), 0, 0, 0, 0, 0, 0, 0, 0x9d, 1, 0x2a, 0x40, 1, 0xf0, 0), 320, 240],
    ["lossless WebP", webp(...ascii("VP8L"), 0, 0, 0, 0, 0x2f, 0x3f, 0xc1, 0x3b, 0), 320, 240],
    ["extended WebP", webp(...ascii("VP8X"), 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0xef, 0, 0), 65536, 240],
  ])("is read from the header of a %s", (_, bytes, width, height) => {
    expect(rasterImageSize(bytes)).toEqual({ width, height });
  });

  it("is unknown for a header cut short, a size of nothing, or no raster image", () => {
    expect(rasterImageSize(PNG.slice(0, 22))).toBeUndefined();
    expect(rasterImageSize(Uint8Array.from(JPEG.slice(0, 14)))).toBeUndefined();
    expect(rasterImageSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0]))).toBeUndefined();
    expect(rasterImageSize(Uint8Array.from([...ascii("GIF89a"), 0, 0, 1, 0]))).toBeUndefined();
    expect(rasterImageSize(Uint8Array.from(ascii("<svg></svg>")))).toBeUndefined();
  });
});
