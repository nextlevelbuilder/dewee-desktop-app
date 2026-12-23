// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it } from "vitest";
import { useHeadingFocusAfter } from "./main-heading-focus";

afterEach(cleanup);

function Notice() {
  const card = useRef<HTMLDivElement>(null);
  useHeadingFocusAfter(card);
  return (
    <div ref={card}>
      <button type="button">Check</button>
    </div>
  );
}

const page = (notice: boolean, heading: boolean) => (
  <>
    <div className="shell-route" data-testid="frame">
      {notice && <Notice />}
      {heading && <h1>Agents</h1>}
    </div>
    <input aria-label="Search" />
  </>
);

/** Shows a page without a heading and takes away the notice that holds the focus. */
async function noticeGone() {
  const view = render(page(true, false));
  screen.getByRole("button", { name: "Check" }).focus();
  await act(async () => view.rerender(page(false, false)));
  return view;
}

it("focuses the page's frame while it has no heading, then the heading", async () => {
  const view = await noticeGone();
  expect(document.activeElement).toBe(screen.getByTestId("frame"));
  await act(async () => view.rerender(page(false, true)));
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
});

it("leaves the focus where the person put it before the heading came", async () => {
  const view = await noticeGone();
  const search = screen.getByRole("textbox", { name: "Search" });
  search.focus();
  await act(async () => view.rerender(page(false, true)));
  expect(document.activeElement).toBe(search);
});

it("waits for a frame that is replaced while a workspace opens", async () => {
  const view = render(page(true, false));
  screen.getByRole("button", { name: "Check" }).focus();
  await act(async () => view.rerender(<p>Opening</p>));
  expect(document.activeElement).toBe(document.body);
  await act(async () => view.rerender(page(false, false)));
  expect(document.activeElement).toBe(screen.getByTestId("frame"));
  await act(async () => view.rerender(page(false, true)));
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
});
