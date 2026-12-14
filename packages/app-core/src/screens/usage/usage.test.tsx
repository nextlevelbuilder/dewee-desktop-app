// @vitest-environment jsdom
import type { Transport } from "@dewee/core";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSwitchedOff, type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import UsageScreen from ".";
import { usageMessages } from "./messages";

afterEach(cleanup);

const show = (handlers: Handlers, setup?: (transport: Transport) => void) => {
  const rendered = renderScreen(<UsageScreen />, { handlers });
  setup?.(rendered.transport);
  return rendered;
};
const quota = () => ({ currency: "VND", monthlyCap: 1_000_000, perAgentDaily: 200_000, atLimit: "pause-agents" });

describe("Usage screen outside demo builds", () => {
  it("does not send the unverified period param and shows the period as text, not a dead control", async () => {
    const { request } = show({ "usage.summary": () => ({ periodStart: "2026-11-01", spent: 10 }), "quota.usage": quota });
    await screen.findByText("— Usage & budget · November");
    expect(request).toHaveBeenCalledWith("usage.summary", undefined, { signal: expect.any(AbortSignal) });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("Other periods aren't available from your server yet.")).toBeTruthy();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
  });

  it("shows one primary action when every read fails", async () => {
    show({ "usage.summary": rejectWith("UNAUTHENTICATED"), "quota.usage": rejectWith("UNAUTHENTICATED") });
    await screen.findByText("Sign in to see this");
    expect(screen.getAllByRole("link", { name: "Sign in" })).toHaveLength(1);
    expect(screen.queryByText("Limits aren't available right now.")).toBeNull();
  });

  it("explains a usage method the server does not offer, with one way back and no retry", async () => {
    show({ "usage.summary": rejectWith("METHOD_NOT_FOUND"), "quota.usage": quota });
    await screen.findByText("Not available on this server");
    expect(screen.getAllByRole("link", { name: "Back to Home" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("tells a member without billing access to ask an admin, without a retry", async () => {
    show({ "usage.summary": rejectWith("PERMISSION_DENIED"), "quota.usage": rejectWith("PERMISSION_DENIED") });
    await screen.findByText("You don't have access to this");
    expect(screen.getByText("Ask a workspace admin for access.")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Back to Home" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("keeps a limits failure inline, with retry only when it can help", async () => {
    // A failure the server says retrying will not fix: no Try again.
    show({ "usage.summary": () => ({ spent: 10 }), "quota.usage": rejectWith("INTERNAL", false) });
    await screen.findByText("Limits aren't available right now.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("Couldn't load this")).toBeNull();
    cleanup();
    show({ "usage.summary": () => ({ spent: 10 }), "quota.usage": rejectWith("UNAVAILABLE", true) });
    expect(await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 })).toBeTruthy();
    cleanup();
    // An unflagged INTERNAL is a server-side failure of a read: worth trying again.
    show({ "usage.summary": () => ({ spent: 10 }), "quota.usage": rejectWith("INTERNAL") });
    expect(await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText("Couldn't load this")).toBeNull();
  });

  it("reads the Gateway's UNAUTHORIZED as a denial of billing access, not a generic error", async () => {
    show({ "usage.summary": rejectWith("UNAUTHORIZED"), "quota.usage": quota });
    expect(await screen.findByText("You don't have access to this")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("asks a signed-out person to sign in and come back to usage", async () => {
    show({ "usage.summary": rejectWith("UNAUTHORIZED"), "quota.usage": quota }, (transport) =>
      vi.spyOn(transport, "state").mockReturnValue("signed-out"),
    );
    expect(await screen.findByText("Sign in to see this")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Sign in" })).toHaveLength(1);
  });

  it("explains a removed membership with a way back Home", async () => {
    show({ "usage.summary": rejectWith("TENANT_ACCESS_REVOKED"), "quota.usage": quota });
    expect(await screen.findByText("You're not a member of this workspace")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Back to Home" })).toHaveLength(1);
  });

  it("keeps an inline limits retry inert until the server's wait is over", async () => {
    const { request } = show({ "usage.summary": () => ({ spent: 10 }), "quota.usage": rejectWith("RATE_LIMITED", true, 9000) });
    await screen.findByText("Limits aren't available right now.");
    const button = screen.getByRole("button", { name: "Try again" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const before = request.mock.calls.length;
    fireEvent.click(button);
    expect(request.mock.calls.length).toBe(before);
  });

  it("asks for a fresh answer when a person tries usage or limits again", async () => {
    const callsOf = (request: { mock: { calls: unknown[][] } }, method: string) => request.mock.calls.filter((c) => c[0] === method);
    for (const method of ["usage.summary", "quota.usage"] as const) {
      const failing = rejectWith("UNAVAILABLE", true);
      const { request } = show({ "usage.summary": () => ({ spent: 10 }), "quota.usage": quota, [method]: failing });
      const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 });
      const before = callsOf(request, method).length;
      fireEvent.click(retry);
      await waitFor(() => expect(callsOf(request, method).length).toBeGreaterThan(before));
      expect(callsOf(request, method)[before]?.[2], method).toMatchObject({ fresh: true });
      // The screen's own first read is not a person's press.
      expect((callsOf(request, method)[0]?.[2] as { fresh?: boolean } | undefined)?.fresh, method).toBeUndefined();
      cleanup();
    }
  });
  it("names values the server did not report, and never guesses the currency", async () => {
    show({ "usage.summary": () => ({ spent: 512_000 }), "quota.usage": () => ({ monthlyCap: 1_000_000 }) });
    await screen.findByText("512,000");
    expect(screen.getAllByText("Not reported by your server").length).toBeGreaterThan(0);
    expect(screen.getByText("Your server doesn't report spend by agent and service yet.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("₫");
  });

  it("reports an unreadable summary as an error, never as no spend", async () => {
    show({ "usage.summary": () => ({ data: "x" }), "quota.usage": quota });
    await screen.findByText("Couldn't load this");
    expect(screen.queryByText("No spend recorded for this period.")).toBeNull();
  });

  it("reports a breakdown it cannot read beside a non-zero total as an error, never as no spend", async () => {
    show({ "usage.summary": () => ({ spent: 5, breakdown: [{ consumer: "q", total: 5 }] }), "quota.usage": quota });
    await screen.findByText("Couldn't load this");
    expect(screen.queryByText("No spend recorded for this period.")).toBeNull();
  });

  it("does not claim no spend when an empty breakdown sits beside a non-zero total", async () => {
    show({ "usage.summary": () => ({ spent: 5, breakdown: [] }), "quota.usage": quota });
    await screen.findByText("Your server doesn't report spend by agent and service yet.");
    expect(screen.queryByText("No spend recorded for this period.")).toBeNull();
  });

  it("says no monthly cap is set when the server reports none, apart from a cap it does not report", async () => {
    show({ "usage.summary": () => ({ spent: 10, currency: "USD" }), "quota.usage": () => ({ currency: "USD", monthlyCap: null }) });
    expect(await screen.findByText("No monthly cap set")).toBeTruthy();
    expect(screen.queryByText("Budget limits aren't reported by your server yet.")).toBeNull();
  });

  it("labels each origin-scoped cap with its origin and never shows it as the workspace monthly cap", async () => {
    const originCaps = [
      { origin: "cron", monthlyCap: 5 },
      { origin: "batch-import", monthlyCap: 7 },
    ];
    show({
      "usage.summary": () => ({ spent: 9, currency: "USD" }),
      "quota.usage": () => ({ currency: "USD", monthlyCap: null, originCaps }),
    });
    expect(await screen.findByText("No monthly cap set")).toBeTruthy();
    expect(screen.getByText("Monthly cap, scheduled runs only")).toBeTruthy();
    expect(screen.getByText("$5.00")).toBeTruthy();
    // An origin the client does not know is shown as the server names it.
    expect(screen.getByText("Monthly cap, batch-import runs only")).toBeTruthy();
    expect(screen.getByText("$7.00")).toBeTruthy();
    // Spend is never read against a scoped cap.
    expect(screen.queryByText("of $5.00")).toBeNull();
    expect(screen.queryByText("Cap reached")).toBeNull();
    // Edits stay off: the scoped rows add no edit control.
    expect(screen.getAllByRole("button", { name: /^Edit/ })).toHaveLength(2);
    // Rows go in label order.
    const rows = screen.getAllByText(/^Monthly cap, /).map((e) => e.textContent);
    expect(rows).toEqual(["Monthly cap, batch-import runs only", "Monthly cap, scheduled runs only"]);
  });

  it("reads spend against the workspace cap only, beside a tighter scoped cap", async () => {
    show({
      "usage.summary": () => ({ spent: 9, currency: "USD" }),
      "quota.usage": () => ({ currency: "USD", monthlyCap: 80, originCaps: [{ origin: "cron", monthlyCap: 5 }] }),
    });
    expect(await screen.findByText("of $80.00")).toBeTruthy();
    expect(screen.getByText("Under cap")).toBeTruthy();
    expect(screen.queryByText("Cap reached")).toBeNull();
    expect(screen.getByText("Monthly cap, scheduled runs only")).toBeTruthy();
  });

  it("names an origin it cannot read as such, and shows a sent origin without control or direction characters", async () => {
    show({
      "usage.summary": () => ({ spent: 1, currency: "USD" }),
      "quota.usage": () => ({
        currency: "USD",
        monthlyCap: null,
        originCaps: [
          { origin: null, monthlyCap: 3 },
          { origin: "‮new\u0007", monthlyCap: 4 },
        ],
      }),
    });
    expect(await screen.findByText("Monthly cap, runs of an origin this app can't name only")).toBeTruthy();
    expect(screen.getByText("Monthly cap, new runs only")).toBeTruthy();
  });

  it("words origin-scoped caps in Vietnamese", async () => {
    renderScreen(<UsageScreen />, {
      locale: "vi",
      handlers: {
        "usage.summary": () => ({ spent: 1, currency: "USD" }),
        "quota.usage": () => ({
          currency: "USD",
          monthlyCap: null,
          originCaps: [
            { origin: "cron", monthlyCap: 5 },
            { origin: "batch-import", monthlyCap: 7 },
          ],
        }),
      },
    });
    expect(await screen.findByText("Hạn mức tháng, chỉ cho lượt chạy theo lịch")).toBeTruthy();
    expect(screen.getByText("Hạn mức tháng, chỉ cho lượt chạy batch-import")).toBeTruthy();
    expect(screen.getByText("Chưa đặt hạn mức tháng")).toBeTruthy();
  });

  it("tells a member whose caps read is refused that only an owner or admin sees them, without a retry", async () => {
    show({ "usage.summary": () => ({ spent: 10, currency: "USD" }), "quota.usage": rejectWith("PERMISSION_DENIED") });
    expect(await screen.findByText("Only a workspace owner or admin can see spend caps.")).toBeTruthy();
    expect(screen.queryByText("Limits aren't available right now.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The rest of the page still shows the member's usage.
    expect(screen.getByText("$10.00")).toBeTruthy();
  });

  it("reads spend against the monthly cap from the limits, only in the same currency", async () => {
    show({ "usage.summary": () => ({ spent: 9, currency: "USD" }), "quota.usage": () => ({ currency: "USD", monthlyCap: 10 }) });
    expect(await screen.findByText("Near cap")).toBeTruthy();
    cleanup();
    show({ "usage.summary": () => ({ spent: 9, currency: "VND" }), "quota.usage": () => ({ currency: "USD", monthlyCap: 10 }) });
    await screen.findByText("Monthly cap");
    expect(screen.queryByText("Near cap")).toBeNull();
  });

  it("says how fresh the numbers are, and nothing about freshness when the server does not know", async () => {
    show({ "usage.summary": () => ({ spent: 0, breakdown: [], dataThrough: "2026-12-12T14:00:00Z" }), "quota.usage": quota });
    expect(await screen.findByText("Data through 12 Dec, 14:00 UTC.")).toBeTruthy();
    expect(screen.getByText("No spend recorded for this period.")).toBeTruthy();
    cleanup();
    show({ "usage.summary": () => ({ spent: 0, breakdown: [], dataThrough: null }), "quota.usage": quota });
    expect(await screen.findByText("No spend recorded for this period.")).toBeTruthy();
    expect(screen.queryByText(/^Data through/)).toBeNull();
  });

  it("keeps budget edits switched off", async () => {
    const { request } = show({ "usage.summary": () => ({ spent: 10, currency: "VND" }), "quota.usage": quota });
    const edit = await screen.findByRole("button", { name: "Edit: Monthly cap" });
    expectSwitchedOff(edit, request);
    expectSwitchedOff(screen.getByRole("button", { name: "Edit: Per agent per day" }), request);
    expect(request.mock.calls.every(([method]) => method === "usage.summary" || method === "quota.usage")).toBe(true);
  });
});

describe("Usage screen pricing line", () => {
  const EN = "One license per workspace. AI model costs go through your own provider.";
  const VI = "Một giấy phép cho mỗi workspace. Chi phí mô hình AI trả qua nhà cung cấp của bạn.";

  it("states the owner's neutral line in both catalogs, and the old headline in neither", () => {
    expect(usageMessages.en.licenseLine).toBe(EN);
    expect(usageMessages.vi.licenseLine).toBe(VI);
    for (const catalog of [usageMessages.en, usageMessages.vi]) {
      const text = Object.values(catalog).join("\n");
      expect(text).not.toMatch(/pay for accepted work/i);
      expect(text).not.toMatch(/not tokens/i);
    }
  });

  it("shows the line directly under the page title in each language", async () => {
    show({ "usage.summary": () => ({ spent: 10, currency: "USD" }), "quota.usage": quota });
    const en = await screen.findByText(EN);
    expect(screen.getByRole("heading", { level: 1, name: usageMessages.en.title }).nextElementSibling).toBe(en);
    cleanup();
    renderScreen(<UsageScreen />, {
      locale: "vi",
      handlers: { "usage.summary": () => ({ spent: 1, currency: "USD" }), "quota.usage": quota },
    });
    const vi = await screen.findByText(VI);
    expect(screen.getByRole("heading", { level: 1, name: usageMessages.vi.title }).nextElementSibling).toBe(vi);
  });

  it("shows the line even when the usage read fails, since it comes from no server number", async () => {
    show({ "usage.summary": () => ({ data: "x" }), "quota.usage": quota });
    await screen.findByText("Couldn't load this");
    expect(screen.getByText(EN)).toBeTruthy();
  });
});

describe("Old pricing headline", () => {
  // Application sources in every app and package; this file is excluded with the other tests.
  const sources = import.meta.glob(
    ["../../../../../{apps,packages}/*/src/**/*.{ts,tsx,js,jsx,mjs}", "!**/*.test.{ts,tsx}", "!**/node_modules/**"],
    { query: "?raw", import: "default", eager: true },
  ) as Record<string, string>;

  it("appears in no application source", () => {
    const paths = Object.keys(sources);
    expect(paths).toContain("./messages.ts");
    expect(paths.some((path) => path.startsWith("../../../../../apps/web/src/"))).toBe(true);
    expect(paths.some((path) => path.startsWith("../../../../../apps/desktop/src/"))).toBe(true);
    const hits = Object.entries(sources)
      .filter(([, text]) => /pay for accepted work|not tokens/i.test(text))
      .map(([path]) => path);
    expect(hits).toEqual([]);
  });
});
