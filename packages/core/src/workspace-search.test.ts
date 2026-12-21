import { describe, expect, it } from "vitest";
import { SEARCH_BODY_MAX, searchQuery, serverKnowsSearchScope, workspaceSearchBody, workspaceSearchBodySize } from "./workspace-search";

describe("workspace search body", () => {
  it("normalizes q to NFC, trims it the ECMAScript way and counts code points", () => {
    // "Đà Nẵng" written decomposed: longer in code points before NFC than after.
    const nfd = "Đà Nẵng".normalize("NFD");
    expect(workspaceSearchBody({ q: `　${nfd}﻿` })).toEqual({ q: "Đà Nẵng" });
    expect(workspaceSearchBody({ q: "ab" })).toEqual({ q: "ab" });
    expect(workspaceSearchBody({ q: "😀".repeat(200) })).toEqual({ q: "😀".repeat(200) });
    // U+0085 is not ECMAScript whitespace, so it stays and counts.
    expect(workspaceSearchBody({ q: "a\u0085" })).toEqual({ q: "a\u0085" });
    // "a" + combining acute is one code point after NFC.
    expect(searchQuery("á")).toBeNull();
    expect(searchQuery("  đ  ")).toBeNull();
  });

  it("puts scopes in the fixed section order and keeps limit and cursor only when given", () => {
    expect(workspaceSearchBody({ q: "bao gia", scopes: ["agents", "knowledge"], limit: 5 })).toEqual({
      q: "bao gia",
      scopes: ["knowledge", "agents"],
      limit: 5,
    });
    expect(workspaceSearchBody({ q: "bao gia", scopes: ["team_tasks"], cursor: "c1" })).toEqual({
      q: "bao gia",
      scopes: ["team_tasks"],
      cursor: "c1",
    });
    expect(workspaceSearchBody({ q: "ab", limit: 1 })).toEqual({ q: "ab", limit: 1 });
    expect(workspaceSearchBody({ q: "ab", limit: 50 })).toEqual({ q: "ab", limit: 50 });
    expect(workspaceSearchBody({ q: "ab", scopes: ["tasks"], cursor: "x".repeat(512) })).toMatchObject({ cursor: "x".repeat(512) });
  });

  it.each([
    undefined,
    null,
    "ab",
    [],
    {},
    { q: null },
    { q: 12 },
    { q: "a" },
    { q: " a 　" },
    { q: "😀".repeat(201) },
    { q: "ab\ud800" },
    { q: "ab", scopes: [] },
    { q: "ab", scopes: null },
    { q: "ab", scopes: "tasks" },
    { q: "ab", scopes: ["messages"] },
    { q: "ab", scopes: ["tasks", "tasks"] },
    { q: "ab", scopes: [1] },
    { q: "ab", limit: null },
    { q: "ab", limit: 0 },
    { q: "ab", limit: 51 },
    { q: "ab", limit: 1.5 },
    { q: "ab", limit: "5" },
    { q: "ab", cursor: "c1" },
    { q: "ab", scopes: ["tasks", "agents"], cursor: "c1" },
    { q: "ab", scopes: ["tasks"], cursor: "" },
    { q: "ab", scopes: ["tasks"], cursor: null },
    { q: "ab", scopes: ["tasks"], cursor: "x".repeat(513) },
    { q: "ab", query: "ab" },
  ])("refuses %j", (input) => {
    expect(workspaceSearchBody(input)).toBeNull();
  });

  it("measures the body as sent, for the 8 KiB cap", () => {
    const padded = { q: `${" ".repeat(SEARCH_BODY_MAX)}ab` };
    expect(workspaceSearchBody(padded)).toEqual({ q: "ab" });
    expect(workspaceSearchBodySize(padded)).toBeGreaterThan(SEARCH_BODY_MAX);
    expect(workspaceSearchBodySize({ q: "ab" })).toBe(10);
  });
});

describe("server knows the search scope", () => {
  it("decides by the workspace_search key under supports, served or not", () => {
    expect(serverKnowsSearchScope({ supports: { workspace_search: true } })).toBe(true);
    expect(serverKnowsSearchScope({ supports: { workspace_search: false, chat_files: true } })).toBe(true);
    for (const meta of [
      null,
      undefined,
      "x",
      {},
      { supports: null },
      { supports: [] },
      { supports: { chat_files: true } },
      { supports: { workspace_search: "true" } },
      { workspace_search: true },
    ])
      expect(serverKnowsSearchScope(meta), JSON.stringify(meta)).toBe(false);
  });
});
