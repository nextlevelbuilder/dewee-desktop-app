// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useSession } from "../../shell/session";
import { createTestRuntime, renderScreen, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { Composer } from "./composer";
import { referenceAt } from "./composer-references";
import { discardUnsettled } from "./unsettled";

afterEach(() => {
  cleanup();
  discardUnsettled();
});

function setup(minimal = false) {
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const { runtime } = createTestRuntime({ demo: false, locale: "vi" });
  const onSend = vi.fn(),
    onOpenApp = vi.fn();
  const agents = ["Đạt hàng", "Đạt", "Đạt", "Đạt\n/run"].map((label, i) => ({ id: String(i), label }));
  renderScreen(
    runtime,
    <Composer
      draftKey="room:refs"
      placeholder="Message"
      minimal={minimal}
      referenceAgents={agents}
      apps={[{ id: "a", label: "Báo cáo" }]}
      onSend={onSend}
      onOpenApp={onOpenApp}
    />,
    "/",
  );
  const field = screen.getByRole("textbox") as HTMLTextAreaElement;
  field.focus();
  const write = (value: string, caret = value.length) =>
    fireEvent.change(field, { target: { value, selectionStart: caret, selectionEnd: caret } });
  const key = (key: string, repeat = false) => fireEvent.keyDown(field, { key, repeat });
  return { field, write, key, onSend, onOpenApp };
}

it("completes a folded name at the caret without sending, ranking exact names first", () => {
  const { field, write, key, onSend } = setup();
  write("ask @dat now", 8);
  expect(screen.getAllByRole("option").map((x) => x.textContent)).toEqual(["@Đạt", "@Đạt hàng"]);
  key("ArrowDown");
  key("Enter");
  expect(field.value).toBe("ask @Đạt hàng now");
  expect(field.selectionStart).toBe("ask @Đạt hàng".length);
  expect(screen.queryByRole("listbox")).toBeNull();
  key("Enter", true);
  expect(onSend).not.toHaveBeenCalled();
  key("Enter");
  expect(onSend).toHaveBeenCalledWith("ask @Đạt hàng now", undefined);
});

it("leaves composition alone and inserts text on an app pick without opening the app", () => {
  const { field, write, key, onSend, onOpenApp } = setup();
  fireEvent.compositionStart(field);
  write("$bao");
  expect(screen.queryByRole("listbox")).toBeNull();
  key("Enter");
  fireEvent.compositionEnd(field);
  expect(screen.getByRole("listbox").getAttribute("aria-label")).toContain("Chèn tên ứng dụng");
  fireEvent.click(screen.getByRole("option"));
  expect(field.value).toBe("$Báo cáo ");
  expect(onOpenApp).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
});

it("dismisses on Escape and selection change", () => {
  const { field, write, key } = setup();
  write("@");
  expect(key("Escape")).toBe(false);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(field.value).toBe("@");
  write("@d");
  field.setSelectionRange(0, 1);
  fireEvent.select(field);
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("stays out of minimal composers", () => {
  const { write } = setup(true);
  write("@");
  expect(screen.queryByRole("listbox")).toBeNull();
  write("$");
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("keeps email, currency, links, escapes, selections inside words and code literal", () => {
  for (const value of [
    "a@b",
    "$23",
    "https://example.org/@d",
    "[click @d",
    "\\@d",
    "`hello @d",
    "```ts\nconst x = @d",
    "~~~\n@d",
    "    @d",
  ]) {
    expect(referenceAt(value, value.length)).toBeNull();
  }
  expect(referenceAt("@desk", 2)).toBeNull();
});

function Refresh({ send }: { send(text: string): void }) {
  const [agents, setAgents] = useState([{ id: "one", label: "Lead" }]);
  return (
    <>
      <Composer draftKey="room:stale" placeholder="Message" onSend={send} referenceAgents={agents} />
      <button type="button" onClick={() => setAgents([{ id: "other", label: "Lead" }])}>
        Refresh
      </button>
    </>
  );
}

it("drops a revoked suggestion without selecting a replacement or sending the draft", () => {
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const { runtime } = createTestRuntime({ demo: false, locale: "en" });
  const send = vi.fn();
  renderScreen(runtime, <Refresh send={send} />, "/");
  const field = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "@le" } });
  expect(screen.getByRole("option")).toBeTruthy();
  fireEvent.click(screen.getByText("Refresh"));
  expect(screen.getByText(/no longer available/)).toBeTruthy();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(field.value).toBe("@le");
  expect(send).not.toHaveBeenCalled();
});
