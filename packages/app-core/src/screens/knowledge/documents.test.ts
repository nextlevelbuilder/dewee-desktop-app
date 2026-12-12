import { describe, expect, it } from "vitest";
import { UnreadableReplyError } from "../../shared/read-failure";
import { documentIdOf, documentTime, parseDocumentDetail, parseDocumentFilter, parseDocumentPage } from "./documents";
import { withdraws } from "./use-documents";

const DOC = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";

describe("knowledge documents model", () => {
  it("reads a page, keeping only what the server sent and dropping rows without a usable id", () => {
    const page = parseDocumentPage({
      documents: [
        { id: DOC, title: " Return policy ", scope: "team", docType: "markdown", summary: "", updatedAt: "2026-12-10T08:00:00Z" },
        { id: "not-a-uuid", title: "Elsewhere" },
        { title: "No id" },
        { id: DOC.toUpperCase(), scope: "workspace-wide" },
      ],
      nextCursor: "eyJwIjoyfQ",
    });
    expect(page).toEqual({
      documents: [
        { id: DOC, title: "Return policy", scope: "team", docType: "markdown", updatedAt: "2026-12-10T08:00:00Z" },
        { id: DOC.toUpperCase(), scope: "other" },
      ],
      nextCursor: "eyJwIjoyfQ",
    });
  });

  it("tells an empty list from an unreadable one, and ends on a page without a cursor", () => {
    expect(parseDocumentPage({ documents: [] })).toEqual({ documents: [] });
    expect(() => parseDocumentPage({})).toThrow(UnreadableReplyError);
    expect(() => parseDocumentPage({ documents: "none" })).toThrow(UnreadableReplyError);
    // A non-empty page with no row this client can open is unreadable, never "no documents".
    expect(() => parseDocumentPage({ documents: [{ id: "x" }] })).toThrow(UnreadableReplyError);
  });

  it("keeps an empty text apart from a text that was not sent", () => {
    expect(parseDocumentDetail({ document: { id: DOC, content: "" } })).toEqual({ id: DOC, scope: "other", content: "" });
    expect(parseDocumentDetail({ document: { id: DOC, content: "  line\n" } }).content).toBe("  line\n");
    expect(parseDocumentDetail({ document: { id: DOC } })).toEqual({ id: DOC, scope: "other" });
    expect(() => parseDocumentDetail({})).toThrow(UnreadableReplyError);
    expect(() => parseDocumentDetail({ document: { id: "../x" } })).toThrow(UnreadableReplyError);
  });

  it("reads known filters and document ids only", () => {
    expect(parseDocumentFilter("personal")).toBe("personal");
    expect(parseDocumentFilter("private")).toBe("all");
    expect(parseDocumentFilter(null)).toBe("all");
    expect(documentIdOf(DOC)).toBe(DOC);
    expect(documentIdOf(`${DOC}/x`)).toBeUndefined();
    expect(documentIdOf(undefined)).toBeUndefined();
    expect(documentTime("2026-12-10T08:00:00Z")?.toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(documentTime("yesterday")).toBeUndefined();
  });

  it("withdraws what was read on a refusal, a missing document or the group off, never on a passing failure", () => {
    for (const kind of ["denied", "not-member", "not-found", "signed-out", "unsupported", "invalid", "unreadable"] as const)
      expect(withdraws({ kind, retryable: false }), kind).toBe(true);
    expect(withdraws({ kind: "unavailable", retryable: false })).toBe(true);
    expect(withdraws({ kind: "unavailable", retryable: true })).toBe(false);
    expect(withdraws({ kind: "rate-limited", retryable: true })).toBe(false);
    expect(withdraws({ kind: "unknown", retryable: false })).toBe(false);
    // No answer at all says nothing about access.
    expect(withdraws({ kind: "not-found", retryable: true, noAnswer: true })).toBe(false);
  });
});
