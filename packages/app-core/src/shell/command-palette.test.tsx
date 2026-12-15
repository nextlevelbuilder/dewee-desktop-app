// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { renderScreen } from "../features/agents/screen-test-harness";
import { CommandPalette } from "./command-palette";

function Probe() {
  const { pathname, search } = useLocation();
  return <output data-testid="at">{`${pathname}${search}`}</output>;
}

const show = (search: "live" | "gated") =>
  renderScreen(
    <>
      <CommandPalette open onClose={() => {}} onShowShortcuts={() => {}} />
      <Probe />
    </>,
    { path: "/", route: "*", capabilities: { search } },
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

  it("does not pick an option with the Enter that confirms an input method's composition", () => {
    show("gated");
    fireEvent.change(box(), { target: { value: "settings" } });
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    expect(at()).toBe("/");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/settings");
  });
});
