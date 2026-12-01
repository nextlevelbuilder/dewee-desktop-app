/**
 * DEMO DATA for the review screen. Code review is a DevBox (workbench) surface,
 * dark in this build, so these samples render read-only and only in a demo runtime.
 */
export type DiffLine = { kind: "context" | "add" | "del"; no: number; text: string };

export interface DiffFile {
  path: string;
  added: number;
  removed: number;
  lines: DiffLine[];
  /** Collapsed files show a summary until expanded. */
  collapsed?: boolean;
}

export const DEMO_REVIEW = {
  ref: "T-148",
  agent: "Code Agent",
  devbox: "web-nhasach",
  room: "web-nhasach",
  title: "Fix combo cart double discount",
  trace: "tr_91bd07e2",
  requestedBy: {
    en: "Requested by you · reviewers: you, the tech lead",
    vi: "Bạn yêu cầu · người duyệt: bạn, trưởng nhóm kỹ thuật",
  },
  files: [
    {
      path: "src/cart/combo.ts",
      added: 1,
      removed: 1,
      lines: [
        { kind: "context", no: 41, text: "const items = cart.filter(isCombo)" },
        { kind: "del", no: 42, text: "total -= combo.discount * items.length" },
        { kind: "add", no: 42, text: "total -= combo.discount" },
        { kind: "context", no: 43, text: "return round(total)" },
      ],
    },
    {
      path: "src/cart/combo.test.ts",
      added: 6,
      removed: 0,
      collapsed: true,
      lines: [
        { kind: "add", no: 58, text: 'it("applies a combo discount once per cart", () => {' },
        { kind: "add", no: 59, text: "  const cart = [book(120_000), book(95_000), tetCombo()]" },
        { kind: "add", no: 60, text: "  expect(checkout(cart).discount).toBe(50_000)" },
        { kind: "add", no: 61, text: "})" },
        { kind: "add", no: 62, text: "" },
        { kind: "add", no: 63, text: 'it("keeps prices for non-combo items", () => { /* … */ })' },
      ],
    },
  ] satisfies DiffFile[],
  evidence: [
    { ok: true, text: "pnpm test cart · 43 passed · 3.4 s" },
    { ok: true, text: "Typecheck" },
    { ok: false, text: "E2E checkout · needs staging" },
  ],
};
