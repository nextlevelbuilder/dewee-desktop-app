import { describe, expect, it, vi } from "vitest";
import {
  MAX_MEDIA_BYTES,
  MAX_MEDIA_FILENAME,
  MAX_MEDIA_FILES,
  mediaFileName,
  mediaOfParams,
  mediaWire,
  parseMediaRef,
  uploadOfParams,
} from "./chat-media";
import { createFixtureTransport } from "./fixture-transport";
import { recheckOnRefusal, resolveFeature, SERVER_ENTRIES } from "./server-capabilities";
import { RpcError } from "./transport";

const REF = { path: "/uploads/u1/notes.txt", filename: "notes.txt", mimeType: "text/plain" };

describe("chat media", () => {
  it("reads an upload answer, and nothing that is not one", () => {
    expect(parseMediaRef({ path: REF.path, filename: REF.filename, mime_type: "text/plain" })).toEqual(REF);
    expect(parseMediaRef({ path: REF.path, filename: REF.filename })).toEqual({ path: REF.path, filename: REF.filename });
    for (const bad of [
      null,
      [],
      { path: "", filename: "a" },
      { path: "/a" },
      { path: "/a", filename: "a\nb" },
      { path: "p".repeat(1025), filename: "a" },
    ])
      expect(parseMediaRef(bad)).toBeNull();
  });

  it("checks a turn's files: none for an empty list, null for anything outside the bounds", () => {
    expect(mediaOfParams({ message: "hi" })).toBeUndefined();
    expect(mediaOfParams({ media: [] })).toBeUndefined();
    expect(mediaOfParams({ media: [REF] })).toEqual([REF]);
    expect(mediaOfParams({ media: Array(MAX_MEDIA_FILES).fill(REF) })).toHaveLength(MAX_MEDIA_FILES);
    expect(mediaOfParams({ media: Array(MAX_MEDIA_FILES + 1).fill(REF) })).toBeNull();
    expect(mediaOfParams({ media: [{ ...REF, filename: "" }] })).toBeNull();
    expect(mediaOfParams({ media: [{ ...REF, mimeType: 3 }] })).toBeNull();
    expect(mediaOfParams({ media: "x" })).toBeNull();
  });

  it("names references as the relay takes them", () => {
    expect(mediaWire([REF, { path: "/a", filename: "a" }])).toEqual([
      { path: REF.path, filename: REF.filename, mime_type: "text/plain" },
      { path: "/a", filename: "a" },
    ]);
  });

  it("uploads under a name the server accepts, keeping the extension", () => {
    expect(mediaFileName("Báo cáo.pdf")).toBe("Báo cáo.pdf");
    expect(mediaFileName("a\u0000b\n.txt")).toBe("ab.txt");
    expect(mediaFileName("  ")).toBe("file");
    const long = mediaFileName(`${"x".repeat(400)}.docx`);
    expect(long).toHaveLength(MAX_MEDIA_FILENAME);
    expect(long.endsWith(".docx")).toBe(true);
  });

  it("takes an upload of one byte to 10 MiB under a valid name", () => {
    const one = new Blob(["a"]);
    expect(uploadOfParams({ file: one, fileName: "a.txt" })).toEqual({ file: one, fileName: "a.txt" });
    expect(uploadOfParams({ file: new Blob([]), fileName: "a.txt" })).toBeNull();
    expect(uploadOfParams({ file: new Blob([new Uint8Array(MAX_MEDIA_BYTES + 1)]), fileName: "a.txt" })).toBeNull();
    expect(uploadOfParams({ file: one, fileName: "" })).toBeNull();
    expect(uploadOfParams({ file: "a", fileName: "a.txt" })).toBeNull();
  });

  it("goes live only when the server reports chat and its attachments child on", () => {
    expect(SERVER_ENTRIES.attachments).toEqual(["chat.attachments"]);
    expect(resolveFeature("attachments", { chat: "on", "chat.attachments": "on" }).availability).toBe("live");
    expect(resolveFeature("attachments", { chat: "on" }).availability).toBe("gated");
    expect(resolveFeature("attachments", { chat: "on", "chat.attachments": "off" }).availability).toBe("gated");
    expect(resolveFeature("attachments", { chat: "off", "chat.attachments": "on" }).availability).toBe("gated");
  });

  it("has the capability map read again when the server refuses an upload", async () => {
    const recheck = vi.fn();
    const refusal = new RpcError({ code: "NOT_FOUND", message: "", details: { relayCode: "not_found" } });
    const inner = createFixtureTransport({
      "chat.media.upload": () => {
        throw refusal;
      },
    });
    const transport = recheckOnRefusal(inner, { recheck });
    await expect(transport.request("chat.media.upload", { file: new Blob(["a"]), fileName: "a.txt" })).rejects.toBe(refusal);
    expect(recheck).toHaveBeenCalledWith(refusal);
  });
});
