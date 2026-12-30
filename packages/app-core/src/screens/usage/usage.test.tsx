// @vitest-environment jsdom
import { DEMO_CAPABILITIES, RpcError, type Transport } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoHandlers } from "../../features/agents/demo";
import { usagePeriodParams } from "../../features/agents/hooks";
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

    it("answers the server's refusal of chosen days with what to change, not a retry, and keeps the limits shown", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-12T15:04:05Z"));
      show({
        "usage.summary": (params) => {
          if (params) throw new RpcError({ code: "INVALID_REQUEST", message: "range" });
          return { spent: 3, currency: "USD" };
        },
        "quota.usage": quota,
      });
      await screen.findByText("$3.00");
      pick("custom");
      fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-01-01" } });
      expect(await screen.findByText("Your server can't read this range. Try other dates.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      // The caps do not depend on the period: a refused range does not hide them.
      expect(screen.getByText("Monthly cap")).toBeTruthy();
    });

    it("sends 366 chosen days but never 367, saying the limit counts both days", async () => {
      const { request } = show({ "usage.summary": () => ({ spent: 3, currency: "USD" }), "quota.usage": quota });
      await screen.findByText("$3.00");
      pick("custom");
      fireEvent.change(screen.getByLabelText("From"), { target: { value: "2024-01-01" } });
      fireEvent.change(screen.getByLabelText("To (included)"), { target: { value: "2024-12-31" } });
      await waitFor(() => expect(summaryCalls(request).at(-1)?.[1]).toEqual({ from: "2024-01-01T00:00:00Z", to: "2025-01-01T00:00:00Z" }));
      const before = summaryCalls(request).length;
      fireEvent.change(screen.getByLabelText("To (included)"), { target: { value: "2025-01-01" } });
      expect(await screen.findByText("Choose a range of at most 366 days, both days included.")).toBeTruthy();
      expect(summaryCalls(request).length).toBe(before);
      // Nothing was refused by the server, and the limits stay shown.
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("Monthly cap")).toBeTruthy();
    });

    it("asks for both dates in full when a field is cleared or holds a year being typed", async () => {
      const { request } = show({ "usage.summary": () => ({ spent: 3, currency: "USD" }), "quota.usage": quota });
      await screen.findByText("$3.00");
      pick("custom");
      await waitFor(() => expect(summaryCalls(request).length).toBe(2));
      fireEvent.change(screen.getByLabelText("From"), { target: { value: "" } });
      expect(await screen.findByText("Enter both dates in full.")).toBeTruthy();
      for (const value of ["0020-10-05", "0202-10-05"]) {
        fireEvent.change(screen.getByLabelText("From"), { target: { value } });
        await act(() => new Promise((r) => setTimeout(r, 500)));
        // A year below 1000 is still being typed, never a range of too many days.
        expect(screen.getByText("Enter both dates in full."), value).toBeTruthy();
        expect(screen.queryByText(/^Choose a range of at most/), value).toBeNull();
      }
      expect(screen.queryByText("Choose a start date on or before the end date.")).toBeNull();
      expect(summaryCalls(request).length).toBe(2);
    });

    it("reads chosen dates only once they stop changing, so a year being typed sends nothing", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-12T15:04:05Z"));
      const { request } = show({ "usage.summary": () => ({ spent: 3, currency: "USD" }), "quota.usage": quota });
      await screen.findByText("$3.00");
      pick("custom");
      await waitFor(() => expect(summaryCalls(request).length).toBe(2));
      const from = screen.getByLabelText("From");
      for (const value of ["0002-10-05", "0020-10-05", "0202-10-05"]) {
        fireEvent.change(from, { target: { value } });
        // A keystroke apart, as typing is.
        await act(() => new Promise((r) => setTimeout(r, 100)));
        // No refusal flashes while the year is typed, and the last figures stay.
        expect(screen.queryByText(/^Choose a range|^Enter both dates/), value).toBeNull();
        expect(screen.getByText("$3.00")).toBeTruthy();
      }
      fireEvent.change(from, { target: { value: "2026-10-05" } });
      await waitFor(() => expect(summaryCalls(request).length).toBe(3));
      expect(summaryCalls(request).at(-1)?.[1]).toEqual({ from: "2026-10-05T00:00:00Z", to: "2026-12-13T00:00:00Z" });
      // The pickers do not offer an end before the start.
      expect((screen.getByLabelText("To (included)") as HTMLInputElement).min).toBe("2026-10-05");
      expect((from as HTMLInputElement).max).toBe("2026-12-12");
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
      fireEvent.change(screen.getByLabelText("Từ ngày"), { target: { value: "2024-01-01" } });
      fireEvent.change(screen.getByLabelText("Đến ngày (tính cả ngày này)"), { target: { value: "2025-01-01" } });
      expect(await screen.findByText("Hãy chọn khoảng tối đa 366 ngày, tính cả ngày đầu và ngày cuối.")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Từ ngày"), { target: { value: "" } });
      expect(await screen.findByText("Hãy nhập đầy đủ cả hai ngày.")).toBeTruthy();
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

  it("shows a $0 monthly cap as a $0 cap that allows no spend, never as no cap", async () => {
    show({ "usage.summary": () => ({ spent: 0, currency: "USD" }), "quota.usage": () => ({ currency: "USD", monthlyCap: 0 }) });
    expect(
      await screen.findByText(
        "This cap is 0, so runs that would cost money are refused. Once any spend counts against it, free runs can be refused too.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("of $0.00")).toBeTruthy();
    expect(screen.getByText("No spend allowed")).toBeTruthy();
    expect(screen.queryByText("No monthly cap set")).toBeNull();
    expect(screen.queryByText("Under cap")).toBeNull();
    expect(screen.queryByText("Cap reached")).toBeNull();
    cleanup();
    renderScreen(<UsageScreen />, {
      locale: "vi",
      handlers: { "usage.summary": () => ({ spent: 0, currency: "USD" }), "quota.usage": () => ({ currency: "USD", monthlyCap: 0 }) },
    });
    expect(
      await screen.findByText(
        "Hạn mức này bằng 0, nên các lượt chạy tốn chi phí đều bị từ chối. Khi đã có chi tiêu tính vào hạn mức, lượt chạy miễn phí cũng có thể bị từ chối.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Không cho phép chi tiêu")).toBeTruthy();
  });

  it.each([
    ["en", "Cap reached", "No more spend allowed", "No spend allowed"],
    ["vi", "Đã chạm hạn mức", "Không được chi thêm", "Không cho phép chi tiêu"],
  ] as const)(
    "says a zero cap is reached once spend is recorded, not only that none is allowed (%s)",
    async (locale, reached, more, none) => {
      renderScreen(<UsageScreen />, {
        locale,
        handlers: { "usage.summary": () => ({ spent: 4, currency: "USD" }), "quota.usage": () => ({ currency: "USD", monthlyCap: 0 }) },
      });
      // The chip never wraps, so it holds only the short status; the rest is text beside it.
      expect((await screen.findByText(reached)).className).toContain("chip");
      expect(screen.getByText(more).className).not.toContain("chip");
      expect(screen.queryByText(none)).toBeNull();
    },
  );

  it("does not say a $0 cap is reached when the server reports no spend figure", async () => {
    show({ "usage.summary": () => ({ currency: "USD", acceptedTasks: 1 }), "quota.usage": () => ({ currency: "USD", monthlyCap: 0 }) });
    expect(await screen.findByText("No spend allowed")).toBeTruthy();
    expect(screen.queryByText(/Cap reached/)).toBeNull();
    expect(screen.queryByText("No more spend allowed")).toBeNull();
  });

  it.each([
    [
      "en",
      "This cap is 0, so scheduled runs are refused when they would cost money. Once any spend counts against it, free runs can be refused too.",
      "This cap is 0, so batch-import runs are refused when they would cost money. Once any spend counts against it, free runs can be refused too.",
      /^This cap is 0/,
    ],
    [
      "vi",
      "Hạn mức này bằng 0, nên lượt chạy theo lịch sẽ bị từ chối nếu tốn chi phí. Khi đã có chi tiêu tính vào hạn mức, lượt chạy miễn phí cũng có thể bị từ chối.",
      "Hạn mức này bằng 0, nên lượt chạy batch-import sẽ bị từ chối nếu tốn chi phí. Khi đã có chi tiêu tính vào hạn mức, lượt chạy miễn phí cũng có thể bị từ chối.",
      /^Hạn mức này bằng 0/,
    ],
  ] as const)("explains a zero cap on one run origin by that origin, and only a zero one (%s)", async (locale, cron, other, any) => {
    const originCaps = [
      { origin: "cron", monthlyCap: 0 },
      { origin: "batch-import", monthlyCap: 0 },
      { origin: "event", monthlyCap: 5 },
    ];
    renderScreen(<UsageScreen />, {
      locale,
      handlers: {
        "usage.summary": () => ({ spent: 4, currency: "USD" }),
        "quota.usage": () => ({ currency: "USD", monthlyCap: null, originCaps }),
      },
    });
    expect(await screen.findByText(cron)).toBeTruthy();
    expect(screen.getByText(other)).toBeTruthy();
    // Neither the $5 cap nor the workspace, which has no cap, is said to refuse runs.
    expect(screen.getAllByText(any)).toHaveLength(2);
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
    expect(await screen.findByText(/^Only a workspace owner or admin can see spend caps\. .*people can keep chatting/)).toBeTruthy();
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

    it.each([
      ["en", /^This cap is 0, so the runs it covers are refused/, /^This cap is 0/],
      ["vi", /^Hạn mức này bằng 0, nên các lượt chạy thuộc hạn mức/, /^Hạn mức này bằng 0/],
    ] as const)("explains each zero cap in force once, and no other cap (%s)", async (locale, listed, any) => {
      const zero = { window: "day", enabled: true, scope: [], costLimit: 0 };
      renderScreen(<UsageScreen />, {
        locale,
        handlers: {
          "usage.summary": () => ({ spent: 4, currency: "USD" }),
          "quota.usage": () => ({
            currency: "USD",
            monthlyCap: 0,
            caps: [
              zero,
              { ...zero, window: "month", scope: [{ kind: "agent" }] },
              // Explained by its own row above the list.
              { ...zero, window: "month" },
              { ...zero, enabled: false },
              { ...zero, costLimit: 5 },
              { window: "day", enabled: true, scope: [], tokenLimit: 0 },
            ],
          }),
        },
      });
      expect(await screen.findAllByText(listed)).toHaveLength(2);
      expect(screen.getAllByText(any)).toHaveLength(3);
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

  describe("a cap at 100%", () => {
    const summary = () => ({ spent: 9, currency: "USD" });
    const cap = { window: "month", enabled: true, scope: [] as object[], costLimit: 10, use: { usedCost: 10 } };
    const read = (caps: object[], extra: object = {}) => ({
      "usage.summary": summary,
      "quota.usage": () => ({ currency: "USD", monthlyCap: 10, caps, ...extra }),
    });

    it("says which runs are paused, never all agents, that people keep chatting and what lifts it", async () => {
      show(read([cap]));
      expect(await screen.findByText("A spend cap is reached, so agent runs billed through a provider API key are paused.")).toBeTruthy();
      expect(screen.getByText("People can keep chatting.")).toBeTruthy();
      expect(screen.getByText(/raises the cap in the workspace console/)).toBeTruthy();
      expect(screen.getByText("At 100%")).toBeTruthy();
    });

    it.each([
      ["one agent", { ...cap, scope: [{ kind: "agent" }] }],
      ["one run origin", { ...cap, origin: "cron" }],
      ["a token limit", { window: "day", enabled: true, scope: [{ kind: "model", name: "m" }], tokenLimit: 5, use: { usedTokens: 6 } }],
    ])("says only the covered runs are paused for a cap on %s", async (_name, scoped) => {
      show(read([scoped]));
      expect(
        await screen.findByText("A spend cap is reached, so the agent runs it covers are paused if billed through a provider API key."),
      ).toBeTruthy();
      expect(screen.queryByText("A spend cap is reached, so agent runs billed through a provider API key are paused.")).toBeNull();
    });

    it("says nothing for a cap below its limit, off, only held up to it, without a use report, or that only notifies", async () => {
      const below = [
        { ...cap, use: { usedCost: 9.99, heldCost: 5 } },
        { ...cap, enabled: false },
        { window: "day", enabled: true, scope: [], costLimit: 1 },
      ];
      show(read(below));
      await screen.findByText("Every spend cap, this window");
      expect(screen.queryByText("People can keep chatting.")).toBeNull();
      expect(screen.queryByText("At 100%")).toBeNull();
      cleanup();
      show(read([cap], { atLimit: "notify" }));
      await screen.findByText("Every spend cap, this window");
      expect(screen.queryByText("People can keep chatting.")).toBeNull();
    });

    it("words the notice in Vietnamese", async () => {
      renderScreen(<UsageScreen />, { locale: "vi", handlers: read([cap]) });
      expect(
        await screen.findByText("Đã chạm hạn mức chi tiêu nên các lượt chạy agent tính phí qua API key của nhà cung cấp đang tạm dừng."),
      ).toBeTruthy();
      expect(screen.getByText("Mọi người vẫn trò chuyện được.")).toBeTruthy();
      cleanup();
      renderScreen(<UsageScreen />, { locale: "vi", handlers: read([{ ...cap, scope: [{ kind: "agent" }] }]) });
      expect(
        await screen.findByText(
          "Đã chạm hạn mức chi tiêu nên các lượt chạy thuộc hạn mức đó đang tạm dừng nếu tính phí qua API key của nhà cung cấp.",
        ),
      ).toBeTruthy();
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

describe("Usage screen in demo builds", () => {
  it("asks the demo fixtures for each month by name and offers no chosen dates, which they cannot answer", async () => {
    const { request } = renderScreen(<UsageScreen />, { demo: true, handlers: demoHandlers });
    await screen.findByText("— Usage & budget · November");
    expect(request).toHaveBeenCalledWith("usage.summary", { period: "this-month" }, { signal: expect.any(AbortSignal) });
    expect(screen.queryByRole("option", { name: "Chosen dates" })).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Period" }), { target: { value: "last-month" } });
    await screen.findByText("— Usage & budget · October");
    expect(request).toHaveBeenCalledWith("usage.summary", { period: "last-month" }, { signal: expect.any(AbortSignal) });
  });

  it("maps each period to the params its runtime takes", () => {
    const now = new Date("2026-12-12T15:04:05Z");
    const custom = { kind: "custom", first: "2026-12-01", last: "2026-12-12" } as const;
    expect(usagePeriodParams({ kind: "this-month" }, true, now)).toEqual({ period: "this-month" });
    expect(usagePeriodParams({ kind: "last-month" }, true, now)).toEqual({ period: "last-month" });
    // The fixtures know only the two months: chosen dates read nothing there.
    expect(usagePeriodParams(custom, true, now)).toBeNull();
    expect(usagePeriodParams({ kind: "this-month" }, false, now)).toBeUndefined();
    expect(usagePeriodParams({ kind: "last-month" }, false, now)).toEqual({ from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" });
    expect(usagePeriodParams(custom, false, now)).toEqual({ from: "2026-12-01T00:00:00Z", to: "2026-12-13T00:00:00Z" });
    expect(usagePeriodParams({ ...custom, first: "2024-01-01", last: "2025-01-01" }, false, now)).toBeNull();
  });
});

describe("changing spend caps", () => {
  const ID = "00000000-0000-4000-8000-0000000000c1";
  const cap = { id: ID, updatedAt: "t1", window: "month", enabled: true, scope: [], costLimit: 50 };
  const open = (handlers: Handlers) =>
    renderScreen(<UsageScreen />, {
      capabilities: { ...DEMO_CAPABILITIES, "spend-caps": "live" },
      handlers: { "usage.summary": () => ({ spent: 1, currency: "USD" }), ...handlers },
    });
  const limits = (caps: unknown[]) => () => ({ currency: "USD", monthlyCap: 50, caps });
  const named = (name: RegExp) => screen.findByRole("button", { name });

  it("sends only what changed, after reading the cap again", async () => {
    const { request } = open({ "quota.usage": limits([cap]), "usage.caps.update": () => ({ policy: {} }) });
    fireEvent.click(await named(/^Edit: Monthly/));
    fireEvent.change(screen.getByLabelText("Cost limit (USD)"), { target: { value: "75.5" } });
    fireEvent.click(await named(/^Save cap$/));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(request).toHaveBeenCalledWith("usage.caps.update", { policyId: ID, policy: { max_cost_micros: 75_500_000 } });
  });

  it("sends nothing over a cap that moved, and shows what it says now", async () => {
    let current = cap;
    const { request } = open({ "quota.usage": () => limits([current])() });
    fireEvent.click(await named(/^Edit: Monthly/));
    current = { ...cap, updatedAt: "t2", costLimit: 90 };
    fireEvent.change(screen.getByLabelText("Cost limit (USD)"), { target: { value: "75" } });
    fireEvent.click(await named(/^Save cap$/));
    expect(await screen.findByText(/nothing was sent/)).toBeTruthy();
    expect((screen.getByLabelText("Cost limit (USD)") as HTMLInputElement).value).toBe("90");
    expect(request.mock.calls.some(([method]) => method === "usage.caps.update")).toBe(false);
  });

  it("takes money amounts exactly, with no floating point refusals", async () => {
    for (const [typed, micros] of [
      ["16384.01", 16_384_010_000],
      ["16384.03", 16_384_030_000],
      ["16384.06", 16_384_060_000],
      [".000001", 1],
    ] as const) {
      const { request } = open({ "quota.usage": limits([]), "usage.caps.create": () => ({ policy: {} }) });
      fireEvent.click(await named(/^Add a cap$/));
      fireEvent.change(screen.getByLabelText("Cost limit (USD)"), { target: { value: typed } });
      fireEvent.click(await named(/^Save cap$/));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(request).toHaveBeenCalledWith("usage.caps.create", { policy: { window: "month", enabled: true, max_cost_micros: micros } });
      cleanup();
    }
  });

  it("changes a cap read with a limit of 0 without touching that limit", async () => {
    const { request } = open({ "quota.usage": limits([{ ...cap, costLimit: 0 }]), "usage.caps.update": () => ({ policy: {} }) });
    fireEvent.click(await named(/^Edit: Monthly/));
    fireEvent.click(screen.getByRole("checkbox", { name: "Cap is on" }));
    fireEvent.click(await named(/^Save cap$/));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(request).toHaveBeenCalledWith("usage.caps.update", { policyId: ID, policy: { enabled: false } });
  });

  it("offers no change on a cap that follows an agent's budget", async () => {
    open({ "quota.usage": limits([{ ...cap, source: "agent_budget_monthly_cents" }]) });
    expect(await screen.findByText(/follows an agent's monthly budget/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^(Edit|Delete): / })).toBeNull();
  });

  it("never reads capabilities again after a lost create, so the warning stays on screen", async () => {
    const refresh = vi.fn();
    renderScreen(<UsageScreen />, {
      capabilities: { ...DEMO_CAPABILITIES, "spend-caps": "live" },
      refresh,
      handlers: {
        "usage.summary": () => ({ spent: 1, currency: "USD" }),
        "quota.usage": limits([]),
        "usage.caps.create": rejectWith("UNAVAILABLE", true),
      },
    });
    fireEvent.click(await named(/^Add a cap$/));
    fireEvent.change(screen.getByLabelText("Token limit"), { target: { value: "1000" } });
    fireEvent.click(await named(/^Save cap$/));
    expect(await screen.findByText(/Couldn't confirm the cap was added/)).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("never offers to send an unconfirmed create again", async () => {
    open({ "quota.usage": limits([]), "usage.caps.create": rejectWith("UNAVAILABLE", true) });
    fireEvent.click(await named(/^Add a cap$/));
    fireEvent.change(screen.getByLabelText("Token limit"), { target: { value: "1000" } });
    fireEvent.click(await named(/^Save cap$/));
    expect(await screen.findByText(/Couldn't confirm the cap was added/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save cap" })).toBeNull();
  });

  it("asks for a limit and refuses what is not one", async () => {
    const { request } = open({ "quota.usage": limits([]) });
    fireEvent.click(await named(/^Add a cap$/));
    fireEvent.click(await named(/^Save cap$/));
    expect(screen.getByText(/Enter at least one limit/)).toBeTruthy();
    for (const value of ["1.5", "0", "-1", "1e3"]) {
      fireEvent.change(screen.getByLabelText("Token limit"), { target: { value } });
      fireEvent.click(await named(/^Save cap$/));
      expect(screen.getByText(/Enter at least one limit/)).toBeTruthy();
    }
    expect(request.mock.calls.some(([method]) => method === "usage.caps.create")).toBe(false);
  });
});
