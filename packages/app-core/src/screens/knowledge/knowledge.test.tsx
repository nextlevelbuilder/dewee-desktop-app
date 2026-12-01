// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectSwitchedOff, renderScreen } from "../../features/agents/screen-test-harness";
import KnowledgeScreen from ".";

afterEach(cleanup);

describe("Knowledge screen outside demo builds", () => {
  it("explains that Knowledge is unavailable, shows no sample sources and keeps its actions switched off", () => {
    const { request } = renderScreen(<KnowledgeScreen />, { path: "/knowledge" });
    expect(screen.getByText("Not available on this server")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Back to Home" })).toHaveLength(1);
    expect(screen.queryByText("DEMO DATA")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(document.body.textContent).not.toContain("Chính sách đổi trả");
    for (const name of ["Connect Drive", "Add document"]) {
      expectSwitchedOff(screen.getByRole("button", { name }), request);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("opens the add-document flow in demo, with the upload itself switched off", async () => {
    const { request } = renderScreen(<KnowledgeScreen />, { demo: true, path: "/knowledge" });
    await screen.findByText("Chính sách đổi trả 2026.pdf");
    screen.getAllByRole("button", { name: "Add document" })[0]?.click();
    const dialog = await screen.findByRole("dialog");
    const submit = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add document");
    expect(submit).toBeDefined();
    if (submit) expectSwitchedOff(submit, request);
    expect(request).not.toHaveBeenCalled();
  });

  it("explains the Drive browser hand-off in demo, with the hand-off itself switched off", async () => {
    const { request } = renderScreen(<KnowledgeScreen />, { demo: true, path: "/knowledge" });
    await screen.findByText("Chính sách đổi trả 2026.pdf");
    screen.getByRole("button", { name: "Connect Drive" }).click();
    await screen.findByRole("dialog");
    expectSwitchedOff(screen.getByRole("button", { name: "Continue in browser" }), request);
    expect(request).not.toHaveBeenCalled();
  });
});
