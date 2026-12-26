// @vitest-environment jsdom
import type { GateReason } from "@dewee/core";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { renderScreen } from "../features/agents/screen-test-harness";
import { CommandPalette } from "./command-palette";

function Probe() {
  const { pathname, search, state } = useLocation();
  return (
    <>
      <output data-testid="at">{`${pathname}${search}`}</output>
      <output data-testid="from">{(state as { from?: string } | null)?.from}</output>
    </>
  );
}

const show = (search: "live" | "gated", locale: "en" | "vi" = "en", reason?: GateReason) =>
  renderScreen(
    <>
      <CommandPalette open onClose={() => {}} onShowShortcuts={() => {}} />
      <Probe />
    </>,
    { path: "/", route: "*", capabilities: { search }, reasons: reason && { search: reason }, locale },
  );
const box = () => screen.getByRole("combobox");
const at = () => screen.getByTestId("at").textContent;

describe("command palette", () => {
  afterEach(cleanup);

  it("offers to search the workspace while search is open and the query is long enough", () => {
    show("live");
    fireEvent.change(box(), { target: { value: "b" } });
    expect(screen.queryByRole("option", { name: /Search the workspace/ })).toBeNull();
    fireEvent.change(box(), { target: { value: " báo giá " } });
    expect(screen.getByRole("option", { name: "Search the workspace for “báo giá”" })).toBeTruthy();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe(`/search?q=${encodeURIComponent("báo giá")}`);
  });

  it("does not offer it while search is not open to this person", () => {
    show("gated");
    fireEvent.change(box(), { target: { value: "báo giá" } });
    expect(screen.queryByRole("option", { name: /Search the workspace/ })).toBeNull();
  });

  it("says a sign-in without search needs renewing, and comes back to the search after it", () => {
    show("gated", "en", "scope-required");
    // Nothing is said before something search would take is typed.
    expect(screen.queryByRole("link", { name: "Sign in again" })).toBeNull();
    fireEvent.change(box(), { target: { value: "báo giá" } });
    expect(screen.getByText(/Your sign-in doesn't include this/).closest('[role="status"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Sign in again" }));
    expect(at()).toBe("/login");
    expect(screen.getByTestId("from").textContent).toBe(`/search?q=${encodeURIComponent("báo giá")}`);
  });

  it("says a role without search has none, in Vietnamese, with no sign-in that would not help", () => {
    show("gated", "vi", "forbidden");
    fireEvent.change(box(), { target: { value: "báo giá" } });
    expect(screen.getByText(/Vai trò của bạn chưa có quyền này/)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("option", { name: /Tìm “/ })).toBeNull();
  });

  it.each(["unsupported", "off", "pending", "unreachable", undefined] as const)(
    "stays quiet about search when the reason is %s",
    (reason) => {
      show("gated", "en", reason);
      fireEvent.change(box(), { target: { value: "settings" } });
      expect(
        screen
          .queryAllByRole("status")
          .map((s) => s.textContent)
          .join(""),
      ).not.toMatch(/Search|sign-in|role/);
    },
  );

  it("still opens a page whose name was typed, with the search offered after it", () => {
    show("live");
    fireEvent.change(box(), { target: { value: "settings" } });
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options.at(-1)).toBe("Search the workspace for “settings”");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/settings");
  });

  it("finds a Vietnamese command typed without accents", () => {
    show("gated", "vi");
    fireEvent.change(box(), { target: { value: "cai dat" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/settings");
  });

  it("does not pick an option with the Enter that confirms an input method's composition", () => {
    show("live");
    fireEvent.change(box(), { target: { value: "settings" } });
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    // WebKit ends the composition first and marks the confirming key with code 229 only.
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
    expect(at()).toBe("/");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/settings");
  });
});
