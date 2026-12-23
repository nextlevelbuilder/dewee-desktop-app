// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderScreen } from "../../features/agents/screen-test-harness";
import { ThreadPanel } from "./thread-panel";

afterEach(cleanup);

it("replies with Enter, but not with the one that confirms a composition in WebKit", () => {
  const thread = { id: "t-1", title: "Orders", replies: [] };
  renderScreen(<ThreadPanel thread={thread} names={[]} onClose={() => {}} onAlsoSend={() => {}} />, { handlers: {} });
  const box = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "xin chào" } });
  fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
  expect(box.value).toBe("xin chào");
  fireEvent.keyDown(box, { key: "Enter" });
  expect(box.value).toBe("");
  expect(screen.getByText("xin chào")).toBeTruthy();
});

it("closes on Escape, but not on the one that cancels a word in an input method", () => {
  const onClose = vi.fn();
  const thread = { id: "t-1", title: "Orders", replies: [] };
  renderScreen(<ThreadPanel thread={thread} names={[]} onClose={onClose} onAlsoSend={() => {}} />, { handlers: {} });
  const box = screen.getByRole("textbox");
  fireEvent.keyDown(box, { key: "Escape", isComposing: true });
  fireEvent.keyDown(box, { key: "Escape", keyCode: 229 });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("uses the Escape it closes on, and leaves one that something else has used", () => {
  const onClose = vi.fn();
  const thread = { id: "t-1", title: "Orders", replies: [] };
  renderScreen(<ThreadPanel thread={thread} names={[]} onClose={onClose} onAlsoSend={() => {}} />, { handlers: {} });
  const used = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  used.preventDefault();
  document.body.dispatchEvent(used);
  expect(onClose).not.toHaveBeenCalled();
  // `fireEvent` answers false once the key was used.
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  expect(onClose).toHaveBeenCalledTimes(1);
});
