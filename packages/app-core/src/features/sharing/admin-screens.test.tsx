// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import Members from "../../screens/members";
import { RoleDialog } from "../../screens/members/member-dialogs";
import PartnerInvite from "../../screens/partner-invite";
import Shared from "../../screens/shared";
import type { AssignableRole, Member } from "./members";
import { description, isOff, nativeDisabled, registerScreenTestEnv, setup } from "./screen-test-utils";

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
    expect(nativeDisabled(confirm)).toBe(true);
    fireEvent.change(input, { target: { value: "trần thị bình" } });
    expect(nativeDisabled(confirm)).toBe(true);
    // Decomposed input (combining marks) still matches after NFC normalisation.
    fireEvent.change(input, { target: { value: "  Trần Thị Bình  ".normalize("NFD") } });
    expect(nativeDisabled(confirm)).toBe(false);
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
    const invite = screen.getByRole("button", { name: "Invite people" });
    expect(isOff(invite)).toBe(true);
    expect(description(invite)).toMatch(/only owners and admins can change them/);
    fireEvent.click(invite);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^More for/ })).toBeNull();
  });

  it("explains members are unavailable outside demo", () => {
    setup(Members, { demo: false });
    expect(screen.getByText("Members aren’t available here yet")).toBeTruthy();
  });
});

describe("Role dialog", () => {
  it("says plainly when the role would not change", () => {
    const members: Member[] = [
      { id: "o", name: "Owner", email: "o@x.example", role: "owner", status: "active" },
      { id: "m", name: "Mai", email: "m@x.example", role: "member", status: "active" },
    ];
    const target = members[1] as Member;
    const newRole: AssignableRole = "member";
    setup(() => (
      <RoleDialog
        workspace="W"
        members={members}
        actorRole="owner"
        member={target}
        role={newRole}
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    ));
    expect(screen.getByText("They already have this role, so there is nothing to change.")).toBeTruthy();
    expect(screen.queryByText(/no longer in the list/)).toBeNull();
    expect(isOff(screen.getByRole("button", { name: "Make Member" }))).toBe(true);
  });
});

describe("Shared room", () => {
  it("shows the approval policy read-only and ends sharing only with the exact room name", async () => {
    setup(Shared);
    const end = await screen.findByRole("button", { name: "End sharing" });
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    for (const r of radios) expect(isOff(r)).toBe(true);
    const checked = radios.findIndex((r) => r.checked);
    const other = radios.find((_, i) => i !== checked);
    if (other) fireEvent.click(other);
    expect(radios.findIndex((r) => r.checked)).toBe(checked);
    fireEvent.click(end);
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "End sharing" });
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Giao-Nhận-Chung" } });
    expect(nativeDisabled(confirm)).toBe(true);
    fireEvent.change(input, { target: { value: "giao-nhận-chung".normalize("NFD") } });
    expect(nativeDisabled(confirm)).toBe(false);
    act(() => (confirm as HTMLButtonElement).click());
    expect(screen.getByText("sharing ended")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "End sharing" })).toBeNull();
    expect(document.activeElement?.getAttribute("role")).toBe("note");
    expect(document.activeElement?.textContent).toMatch(/Giao Nhận Mẫu/);
  });

  it("offers ending sharing only to owners and admins", async () => {
    setup(Shared, { user: "demo-binh" });
    const end = await screen.findByRole("button", { name: "End sharing" });
    expect(isOff(end)).toBe(true);
    expect(description(end)).toMatch(/Only workspace owners and admins/);
    fireEvent.click(end);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("approved by both owners")).toBeTruthy();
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
    expect(nativeDisabled(screen.getByRole("button", { name: "Next" }))).toBe(false);
    fireEvent.change(input, { target: { value: "bad handle" } });
    expect(nativeDisabled(screen.getByRole("button", { name: "Next" }))).toBe(true);
  });

  it("is view-only for a plain member", async () => {
    setup(PartnerInvite, { user: "demo-binh" });
    expect(await screen.findByText("View only")).toBeTruthy();
    const find = screen.getByRole("button", { name: "Find" });
    expect(isOff(find)).toBe(true);
    expect(description(find)).toMatch(/Only workspace owners and admins/);
    const next = screen.getByRole("button", { name: "Next" });
    expect(isOff(next)).toBe(true);
    const input = screen.getByRole("textbox", { name: "Partner workspace" });
    fireEvent.change(input, { target: { value: "giaonhanmau" } });
    const form = input.closest("form");
    if (!form) throw new Error("Find is not inside a form");
    // Click guard: clicking Find must not even submit the form.
    const submitted = vi.fn();
    form.addEventListener("submit", submitted);
    fireEvent.click(find);
    expect(submitted).not.toHaveBeenCalled();
    expect(screen.queryByText("verified domain giaonhanmau.example")).toBeNull();
    // Submit guard: a submit that reaches the form anyway (Enter in the field) looks nothing up.
    fireEvent.submit(form);
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("verified domain giaonhanmau.example")).toBeNull();
    // It stops before validation too: an invalid handle submitted here is not even checked,
    // so the field is never marked invalid. Without the guard, validation runs and marks it.
    fireEvent.change(input, { target: { value: "bad handle" } });
    fireEvent.submit(form);
    expect(input.getAttribute("aria-invalid")).toBe("false");
    fireEvent.click(next);
    expect(screen.getByText("1 Partner").getAttribute("aria-current")).toBe("step");
  });

  it("submits the form from Find when lookup is allowed (control for the click guard)", async () => {
    setup(PartnerInvite);
    await screen.findByText(/In this demo, try/);
    const input = screen.getByRole("textbox", { name: "Partner workspace" });
    fireEvent.change(input, { target: { value: "giaonhanmau" } });
    const submitted = vi.fn();
    input.closest("form")?.addEventListener("submit", submitted);
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(screen.getByText("verified domain giaonhanmau.example")).toBeTruthy();
  });

  it("gates lookup and sending outside demo", () => {
    setup(PartnerInvite, { demo: false });
    expect(screen.getByText("Partner invites aren’t available here yet")).toBeTruthy();
    const find = screen.getByRole("button", { name: "Find" });
    expect(isOff(find)).toBe(true);
    expect(isOff(screen.getByRole("button", { name: "Next" }))).toBe(true);
    fireEvent.click(find);
    expect(screen.queryByText(/verified domain/)).toBeNull();
  });
});
