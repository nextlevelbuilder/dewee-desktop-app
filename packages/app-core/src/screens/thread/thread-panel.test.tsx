// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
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
