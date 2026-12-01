// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import Members from "../../screens/members";
import PartnerInvite from "../../screens/partner-invite";
import Shared from "../../screens/shared";
import { description, disabled, registerScreenTestEnv, setup } from "./screen-test-utils";

registerScreenTestEnv();

describe("Members", () => {
  it("protects the last owner and removes a member only after typing the exact name", async () => {
    setup(Members);
    expect(await screen.findByText("last owner")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Role for Duy" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More for Trần Thị Bình" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace…" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Account e-mail: binh@nhasachmay.example")).toBeTruthy();
    const confirm = within(dialog).getByRole("button", { name: "Remove Trần Thị Bình" });
    const input = within(dialog).getByRole("textbox");
    expect(disabled(confirm)).toBe(true);
    fireEvent.change(input, { target: { value: "trần thị bình" } });
    expect(disabled(confirm)).toBe(true);
    // Decomposed input (combining marks) still matches after NFC normalisation.
    fireEvent.change(input, { target: { value: "  Trần Thị Bình  ".normalize("NFD") } });
    expect(disabled(confirm)).toBe(false);
    fireEvent.click(confirm);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Trần Thị Bình (former)")).toBeTruthy();
    expect(screen.getByText("Trần Thị Bình was removed.")).toBeTruthy();
    // The row's More button is gone, so focus lands on the table, not the page.
    expect(document.activeElement).toBe(screen.getByRole("table", { name: "Workspace members" }));
  });

  it("closes the More menu when focus leaves it", async () => {
    setup(Members);
    fireEvent.click(await screen.findByRole("button", { name: "More for Trần Thị Bình" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Invite people" }).focus());
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("returns focus to the More button when the remove dialog is dismissed", async () => {
    setup(Members);
    const more = await screen.findByRole("button", { name: "More for Trần Thị Bình" });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace…" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("asks for confirmation before a role change", async () => {
    setup(Members);
    fireEvent.change(await screen.findByRole("combobox", { name: "Role for Nguyễn Văn An" }), { target: { value: "member" } });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Nguyễn Văn An will become Member in Nhà Sách Mây.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect((screen.getByRole("combobox", { name: "Role for Nguyễn Văn An" }) as HTMLSelectElement).value).toBe("admin");
  });

  it("is read-only for a plain member", async () => {
    setup(Members, { user: "demo-binh" });
    expect(await screen.findByText("You can see members, but only owners and admins can change them.")).toBeTruthy();
    expect(disabled(screen.getByRole("button", { name: "Invite people" }))).toBe(true);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^More for/ })).toBeNull();
  });

  it("explains members are unavailable outside demo", () => {
    setup(Members, { demo: false });
    expect(screen.getByText("Members aren’t available here yet")).toBeTruthy();
  });
});

describe("Shared room", () => {
  it("shows the approval policy read-only and ends sharing only with the exact room name", async () => {
    setup(Shared);
    const end = await screen.findByRole("button", { name: "End sharing" });
    for (const r of screen.getAllByRole("radio")) expect(r.matches(":disabled")).toBe(true);
    fireEvent.click(end);
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "End sharing" });
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Giao-Nhận-Chung" } });
    expect(disabled(confirm)).toBe(true);
    fireEvent.change(input, { target: { value: "giao-nhận-chung".normalize("NFD") } });
    expect(disabled(confirm)).toBe(false);
    act(() => (confirm as HTMLButtonElement).click());
    expect(screen.getByText("sharing ended")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "End sharing" })).toBeNull();
    expect(document.activeElement?.getAttribute("role")).toBe("note");
    expect(document.activeElement?.textContent).toMatch(/Giao Nhận Mẫu/);
  });

  it("offers ending sharing only to owners and admins", async () => {
    setup(Shared, { user: "demo-binh" });
    const end = await screen.findByRole("button", { name: "End sharing" });
    expect(disabled(end)).toBe(true);
    expect(description(end)).toMatch(/Only workspace owners and admins/);
  });

  it("opens the room named in the URL and refuses any other id", async () => {
    setup(Shared, { path: "/shared/:roomId?", url: "/shared/demo-room-giao-nhan" });
    expect(await screen.findByRole("heading", { name: "# giao-nhận-chung" })).toBeTruthy();
    cleanup();
    setup(Shared, { path: "/shared/:roomId?", url: "/shared/some-other-room" });
    expect(await screen.findByRole("heading", { name: "This shared room isn’t here" })).toBeTruthy();
    expect(screen.queryByText(/giao-nhận-chung/)).toBeNull();
  });

  it("explains shared rooms are unavailable outside demo", () => {
    setup(Shared, { demo: false });
    expect(screen.getAllByText("Shared rooms aren’t available here yet").length).toBeGreaterThan(0);
  });
});

describe("Partner invite", () => {
  it("finds a verified partner and leaves the request pending in demo", async () => {
    setup(PartnerInvite);
    expect(await screen.findByText(/In this demo, try “giaonhanmau”/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Partner workspace" }), { target: { value: "GiaoNhanMau" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(screen.getByText("verified domain giaonhanmau.example")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(document.activeElement?.textContent).toContain("They can");
    fireEvent.click(screen.getByRole("button", { name: "Send request to their owner" }));
    expect(screen.getByText("waiting for their owner")).toBeTruthy();
    expect(document.activeElement?.textContent).toContain("Request sent to Giao Nhận Mẫu");
  });

  it("forgets a found partner when the handle is edited", async () => {
    setup(PartnerInvite);
    await screen.findByText(/In this demo, try/);
    const input = screen.getByRole("textbox", { name: "Partner workspace" });
    fireEvent.change(input, { target: { value: "giaonhanmau" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(disabled(screen.getByRole("button", { name: "Next" }))).toBe(false);
    fireEvent.change(input, { target: { value: "bad handle" } });
    expect(disabled(screen.getByRole("button", { name: "Next" }))).toBe(true);
  });

  it("is view-only for a plain member", async () => {
    setup(PartnerInvite, { user: "demo-binh" });
    expect(await screen.findByText("View only")).toBeTruthy();
    const find = screen.getByRole("button", { name: "Find" });
    expect(disabled(find)).toBe(true);
    expect(description(find)).toMatch(/Only workspace owners and admins/);
    expect(disabled(screen.getByRole("button", { name: "Next" }))).toBe(true);
  });

  it("gates lookup and sending outside demo", () => {
    setup(PartnerInvite, { demo: false });
    expect(screen.getByText("Partner invites aren’t available here yet")).toBeTruthy();
    expect(disabled(screen.getByRole("button", { name: "Find" }))).toBe(true);
    expect(disabled(screen.getByRole("button", { name: "Next" }))).toBe(true);
  });
});
