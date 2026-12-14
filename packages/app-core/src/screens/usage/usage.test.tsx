// @vitest-environment jsdom
import { RpcError, type Transport } from "@dewee/core";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSwitchedOff, type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import UsageScreen from ".";

afterEach(cleanup);

const show = (handlers: Handlers, setup?: (transport: Transport) => void) => {
  const rendered = renderScreen(<UsageScreen />, { handlers });
  setup?.(rendered.transport);
  return rendered;
};
const quota = () => ({ currency: "VND", monthlyCap: 1_000_000, perAgentDaily: 200_000, atLimit: "pause-agents" });

describe("Usage screen outside demo builds", () => {
  it("reads this month by default, sending no range, and names the month the server reports", async () => {
    const { request } = show({ "usage.summary": () => ({ periodStart: "2026-11-01", spent: 10 }), "quota.usage": quota });
    await screen.findByText("— Usage & budget · November");
    expect(request).toHaveBeenCalledWith("usage.summary", undefined, { signal: expect.any(AbortSignal) });
    expect((screen.getByRole("combobox", { name: "Period" }) as HTMLSelectElement).value).toBe("this-month");
    expect(screen.queryByText("DEMO DATA")).toBeNull();
  });

  describe("period select", () => {
    afterEach(() => vi.useRealTimers());
    const pick = (value: string) => fireEvent.change(screen.getByRole("combobox", { name: "Period" }), { target: { value } });
    const summaryCalls = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter((c) => c[0] === "usage.summary");

    it("reads last month from the server as a UTC range, without reading its spend against today's cap", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-12T15:04:05Z"));
      const { request } = show({
        "usage.summary": (params) =>
          params
            ? { periodStart: "2026-11-01T00:00:00Z", spent: 12, currency: "USD" }
            : { periodStart: "2026-12-01T00:00:00Z", spent: 9, currency: "USD" },
        "quota.usage": () => ({ currency: "USD", monthlyCap: 10 }),
      });
      expect(await screen.findByText("Near cap")).toBeTruthy();
      pick("last-month");
      await screen.findByText("— Usage & budget · November");
      expect(summaryCalls(request).at(-1)?.[1]).toEqual({ from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" });
      expect(screen.getByText("$12.00")).toBeTruthy();
      expect(screen.getByText("Spent")).toBeTruthy();
      expect(screen.queryByText("Cap reached")).toBeNull();
      expect(screen.queryByText("of $10.00")).toBeNull();
      // The limits are still the current ones, shown as they are.
      expect(screen.getByText("Monthly cap")).toBeTruthy();
    });

    it("reads chosen UTC days with the last day included, and reads nothing for days that name no range", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-12T15:04:05Z"));
      const { request } = show({ "usage.summary": () => ({ spent: 3, currency: "USD" }), "quota.usage": quota });
      await screen.findByText("$3.00");
      pick("custom");
      const from = screen.getByLabelText("From") as HTMLInputElement;
      const to = screen.getByLabelText("To (included)") as HTMLInputElement;
      expect([from.value, to.value]).toEqual(["2026-12-01", "2026-12-12"]);
      expect(screen.getByText("Dates are in UTC.")).toBeTruthy();
      await waitFor(() => expect(summaryCalls(request).at(-1)?.[1]).toEqual({ from: "2026-12-01T00:00:00Z", to: "2026-12-13T00:00:00Z" }));
      fireEvent.change(from, { target: { value: "2026-10-05" } });
      fireEvent.change(to, { target: { value: "2026-10-20" } });
      await waitFor(() => expect(summaryCalls(request).at(-1)?.[1]).toEqual({ from: "2026-10-05T00:00:00Z", to: "2026-10-21T00:00:00Z" }));
      const before = summaryCalls(request).length;
      fireEvent.change(to, { target: { value: "2026-10-01" } });
      expect(await screen.findByText("Choose a start date on or before the end date.")).toBeTruthy();
      expect(summaryCalls(request).length).toBe(before);
      expect(screen.queryByText("Spent")).toBeNull();
    });

    it("answers the server's refusal of chosen days with what to change, not a retry", async () => {
      show({
        "usage.summary": (params) => {
          if (params) throw new RpcError({ code: "INVALID_REQUEST", message: "range" });
          return { spent: 3, currency: "USD" };
        },
        "quota.usage": quota,
      });
      await screen.findByText("$3.00");
      pick("custom");
      fireEvent.change(screen.getByLabelText("From"), { target: { value: "2024-01-01" } });
      expect(await screen.findByText("Your server can't read this range. Choose dates at most 366 days apart.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("words the period choice in Vietnamese", async () => {
      renderScreen(<UsageScreen />, {
        locale: "vi",
        handlers: { "usage.summary": () => ({ spent: 1, currency: "USD" }), "quota.usage": quota },
      });
      fireEvent.change(await screen.findByRole("combobox", { name: "Kỳ" }), { target: { value: "custom" } });
      expect(screen.getByLabelText("Từ ngày")).toBeTruthy();
      expect(screen.getByLabelText("Đến ngày (tính cả ngày này)")).toBeTruthy();
      expect(screen.getByText("Ngày tính theo giờ UTC.")).toBeTruthy();
      expect(screen.getByRole("option", { name: "Tháng trước" })).toBeTruthy();
    });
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

  describe("caps list", () => {
    const caps = [
      {
        window: "month",
        enabled: true,
        scope: [],
        costLimit: 80,
        use: { usedCost: 12.34, heldCost: 0.5, usedTokens: 10, heldTokens: 0, windowEnd: "2027-01-01T00:00:00Z" },
      },
      { window: "day", enabled: true, scope: [{ kind: "agent" }], origin: "cron", costLimit: 2.5 },
      {
        window: "hour",
        enabled: false,
        scope: [
          { kind: "provider-type", name: "openai" },
          { kind: "model", name: "gpt-x" },
        ],
        tokenLimit: 1000,
        use: { usedTokens: 400, heldTokens: 25 },
      },
      { window: "fortnight", enabled: true, scope: [{ kind: "provider" }], origin: null, costLimit: 3 },
      // A scope the screen cannot read is never shown as the whole workspace.
      { window: "month", enabled: true, scope: [{ kind: "tenant" }], costLimit: 1 },
    ];

    it("shows each cap's window, scope, limit and the window's use as reported, never summed", async () => {
      show({ "usage.summary": () => ({ spent: 9, currency: "USD" }), "quota.usage": () => ({ currency: "USD", monthlyCap: 80, caps }) });
      expect(await screen.findByText("Every spend cap, this window")).toBeTruthy();
      expect(screen.getByText("Monthly · whole workspace")).toBeTruthy();
      expect(
        screen.getByText("Used: $12.34 · 10 tokens. Held for runs in progress: $0.50. This window ends 1 Jan, 00:00 UTC."),
      ).toBeTruthy();
      expect(screen.getByText("Daily · one agent · scheduled runs")).toBeTruthy();
      expect(screen.getByText("Hourly · openai models, model gpt-x")).toBeTruthy();
      expect(screen.getByText("1,000 tokens")).toBeTruthy();
      expect(screen.getByText("Used: 400 tokens. Held for runs in progress: 25 tokens.")).toBeTruthy();
      expect(screen.getByText("Off")).toBeTruthy();
      expect(screen.getByText("Per fortnight · one provider connection · runs of an origin this app can't name")).toBeTruthy();
      expect(screen.getAllByText("Use in this window isn't reported.")).toHaveLength(2);
      expect(screen.getAllByRole("listitem")).toHaveLength(4);
      // Nothing derived: no remaining amount and no added-up total.
      expect(document.body.textContent).not.toMatch(/remaining|\$12\.84|\$67/);
    });

    it("says no caps are set, and shows no list when the server does not list them", async () => {
      show({
        "usage.summary": () => ({ spent: 9, currency: "USD" }),
        "quota.usage": () => ({ currency: "USD", monthlyCap: null, caps: [] }),
      });
      expect(await screen.findByText("No spend caps are set.")).toBeTruthy();
      cleanup();
      show({ "usage.summary": () => ({ spent: 9, currency: "USD" }), "quota.usage": () => ({ currency: "USD", monthlyCap: null }) });
      await screen.findByText("No monthly cap set");
      expect(screen.queryByText("Every spend cap, this window")).toBeNull();
    });

    it("words the caps list in Vietnamese", async () => {
      renderScreen(<UsageScreen />, {
        locale: "vi",
        handlers: {
          "usage.summary": () => ({ spent: 1, currency: "USD" }),
          "quota.usage": () => ({ currency: "USD", monthlyCap: 80, caps }),
        },
      });
      expect(await screen.findByText("Mọi hạn mức chi tiêu, kỳ hiện tại")).toBeTruthy();
      expect(document.body.textContent).toContain("Kỳ này kết thúc lúc");
      expect(screen.getByText("Theo ngày · một agent · lượt chạy theo lịch")).toBeTruthy();
      expect(screen.getByText("Đang tắt")).toBeTruthy();
    });
  });

  it("keeps budget edits switched off", async () => {
    const { request } = show({ "usage.summary": () => ({ spent: 10, currency: "VND" }), "quota.usage": quota });
    const edit = await screen.findByRole("button", { name: "Edit: Monthly cap" });
    expectSwitchedOff(edit, request);
    expectSwitchedOff(screen.getByRole("button", { name: "Edit: Per agent per day" }), request);
    expect(request.mock.calls.every(([method]) => method === "usage.summary" || method === "quota.usage")).toBe(true);
  });
});
