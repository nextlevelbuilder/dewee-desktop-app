import { describe, expect, it, vi } from "vitest";
import {
  isMediaFileName,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_FILENAME,
  MAX_MEDIA_FILES,
  mediaFileName,
  mediaOfParams,
  mediaWire,
  parseMediaRef,
  shownFileName,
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

  it("removes C1 controls, format characters and path parts, the same set the desktop host refuses", () => {
    expect(mediaFileName("a\u0085b.txt")).toBe("ab.txt");
    // A right-to-left override would show "invoice‮fdp.exe" as "invoiceexe.pdf".
    expect(mediaFileName("invoice\u202efdp.exe")).toBe("invoicefdp.exe");
    expect(mediaFileName("a\u200bb\ufeff.txt")).toBe("ab.txt");
    expect(mediaFileName("C:\\Users\\me\\report.pdf")).toBe("report.pdf");
    expect(mediaFileName("../../etc/passwd")).toBe("passwd");
    expect(mediaFileName("..")).toBe("file");
    expect(mediaFileName("dir/")).toBe("file");
    for (const unsafe of ["a\u0085b", "a\u202eb", "a\u2066b", "a/b", "a\\b", "..", ".", " a", "a\u00adb", "a\udb40\udc41b"]) {
      expect(isMediaFileName(unsafe), JSON.stringify(unsafe)).toBe(false);
    }
    for (const safe of ['Báo cáo "Q4".txt', "a.b", "💾 notes.md", "日本語.pdf"]) {
      expect(isMediaFileName(safe), safe).toBe(true);
    }
  });

  it("shortens on a grapheme boundary, never splitting an emoji or an accent", () => {
    // 🧑‍💻 is five UTF-16 units; a cut by units could leave half of it.
    const emoji = mediaFileName(`${"🧑‍💻".repeat(60)}.png`);
    expect(emoji.length).toBeLessThanOrEqual(MAX_MEDIA_FILENAME);
    expect(emoji.endsWith(".png")).toBe(true);
    expect(emoji.slice(0, -4)).toBe("🧑‍💻".repeat(50));
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(emoji)).toBe(false);
    // "ệ" written as e + two combining marks stays whole.
    const accent = mediaFileName(`${"e\u0323\u0302".repeat(100)}.txt`);
    expect(accent.slice(0, -4)).toBe("e\u0323\u0302".repeat(83));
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

describe("a file name as a message shows it", () => {
  it("drops bidi overrides, isolates and controls, keeps the name's own letters, and is empty when nothing is left", () => {
    expect(shownFileName("invoice\u202Efdp.exe")).toBe("invoicefdp.exe");
    expect(shownFileName("\u2067report\u2069.pdf")).toBe("report.pdf");
    expect(shownFileName("báo cáo quý 3.docx")).toBe("báo cáo quý 3.docx");
    expect(shownFileName("تقرير.pdf")).toBe("تقرير.pdf");
    expect(shownFileName("\u202e\u200f ")).toBe("");
    expect(shownFileName("")).toBe("");
    expect(shownFileName("dir/..")).toBe("");
  });

  it("keeps a long name's extension within the name limit", () => {
    const shown = shownFileName(`${"x".repeat(400)}.xlsx`);
    expect(shown.length).toBeLessThanOrEqual(MAX_MEDIA_FILENAME);
    expect(shown.endsWith(".xlsx")).toBe(true);
  });
});
