// @vitest-environment jsdom
import { Segmented, type SegmentedProps } from "@dewee/ui";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

afterEach(cleanup);

type Choice = "light" | "dark" | "system";
const OPTIONS = [
  { value: "light" as const, label: "Daylight" },
  { value: "dark" as const, label: "Lamplight" },
  { value: "system" as const, label: "System" },
];

type Kind = SegmentedProps<Choice>["kind"];

function Control({ kind, extra = {} }: { kind: Kind; extra?: Partial<{ tabId: (v: Choice) => string; controls: string }> }) {
  const [value, setValue] = useState<Choice>("light");
  const props = { label: "Theme", value, options: OPTIONS, onChange: setValue, describedBy: "hint" };
  return (
    <>
      <p id="hint">Applies to this device.</p>
      {kind === "tabs" ? <Segmented kind="tabs" {...props} {...extra} /> : <Segmented kind={kind} {...props} />}
    </>
  );
}

/** The options marked with the shared selected style. */
const marked = () => [...document.querySelectorAll(".seg-on")].map((el) => el.textContent);

describe("one segmented control", () => {
  it.each(["radio", "tabs", "toggles"] as const)("%s: one track, the selected option alone marked, no inline style", (kind) => {
    render(<Control kind={kind} />);
    const tracks = document.querySelectorAll(".seg");
    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.getAttribute("style")).toBeNull();
    expect(marked()).toEqual(["Daylight"]);
    const role = kind === "radio" ? "radio" : kind === "tabs" ? "tab" : "button";
    fireEvent.click(screen.getByRole(role, { name: "Lamplight" }));
    expect(marked()).toEqual(["Lamplight"]);
    for (const el of document.querySelectorAll(".seg .btn, .seg .btn-g")) expect(el.getAttribute("style")).toBeNull();
  });

  it.each([
    ["radio", "group"],
    ["tabs", "tablist"],
    ["toggles", "group"],
  ] as const)("%s: announces its name and helper text with the group", (kind, role) => {
    render(<Control kind={kind} />);
    const group = screen.getByRole(role, { name: "Theme" });
    expect(group.getAttribute("aria-describedby")).toBe("hint");
  });

  it("radio: native radio inputs sharing one name, so the browser gives one tab stop and arrow keys", () => {
    render(<Control kind="radio" />);
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(3);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    // Visually hidden, so the focus ring is drawn on the segment (`.seg > label:has(input:focus-visible)`).
    expect(radios.every((r) => r.classList.contains("sr") && r.parentElement?.matches(".seg > label"))).toBe(true);
    expect(radios.map((r) => r.checked)).toEqual([true, false, false]);
    fireEvent.click(radios[2]!);
    expect((screen.getByRole("radio", { name: "System" }) as HTMLInputElement).checked).toBe(true);
  });

  it("tabs: only the selected tab is in the Tab order; Left/Right wrap and Home/End jump, moving focus and selection", () => {
    render(<Control kind="tabs" />);
    const tab = (name: string) => screen.getByRole("tab", { name });
    const selected = () => screen.getAllByRole("tab").filter((t) => t.getAttribute("aria-selected") === "true")[0];
    expect(screen.getAllByRole("tab").map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    const list = screen.getByRole("tablist");
    tab("Daylight").focus();
    const press = (key: string) => fireEvent.keyDown(document.activeElement ?? list, { key });
    press("ArrowLeft");
    expect(selected()).toBe(tab("System"));
    expect(document.activeElement).toBe(tab("System"));
    press("ArrowRight");
    expect(selected()).toBe(tab("Daylight"));
    expect(document.activeElement).toBe(tab("Daylight"));
    press("End");
    expect(selected()).toBe(tab("System"));
    expect(document.activeElement).toBe(tab("System"));
    press("Home");
    expect(selected()).toBe(tab("Daylight"));
    expect(document.activeElement).toBe(tab("Daylight"));
    expect(screen.getAllByRole("tab").map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    // Other keys are left to the page.
    expect(fireEvent.keyDown(tab("Daylight"), { key: "ArrowDown" })).toBe(true);
    expect(selected()).toBe(tab("Daylight"));
  });

  it("tabs: cancels the browser's own action for the keys it handles, so Home/End and the arrows do not scroll the page", () => {
    render(<Control kind="tabs" />);
    for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
      const current = screen.getAllByRole("tab").find((t) => t.getAttribute("aria-selected") === "true");
      // fireEvent returns false when the handler called preventDefault.
      expect(fireEvent.keyDown(current!, { key }), key).toBe(false);
    }
  });

  it.each([
    ["altKey", "ArrowLeft"],
    ["ctrlKey", "End"],
    ["metaKey", "ArrowRight"],
    ["shiftKey", "Home"],
  ] as const)("tabs: leaves %s with %s to the browser", (modifier, key) => {
    render(<Control kind="tabs" />);
    const tab = screen.getByRole("tab", { name: "Lamplight" });
    fireEvent.click(tab);
    tab.focus();
    expect(fireEvent.keyDown(tab, { key, [modifier]: true })).toBe(true);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab);
  });

  it("tabs: Left and Right follow the reading direction in a right-to-left page", () => {
    render(
      <div dir="rtl">
        <Control kind="tabs" />
      </div>,
    );
    const tab = (name: string) => screen.getByRole("tab", { name });
    tab("Daylight").focus();
    fireEvent.keyDown(tab("Daylight"), { key: "ArrowLeft" });
    expect(tab("Lamplight").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Lamplight"));
    fireEvent.keyDown(tab("Lamplight"), { key: "ArrowRight" });
    expect(tab("Daylight").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Daylight"));
  });

  it("tabs: ties each tab to its panel when given ids", () => {
    render(<Control kind="tabs" extra={{ tabId: (v) => `t-${v}`, controls: "panel" }} />);
    const tab = screen.getByRole("tab", { name: "Lamplight" });
    expect(tab.id).toBe("t-dark");
    expect(tab.getAttribute("aria-controls")).toBe("panel");
  });

  it("toggles: each option is a pressed or unpressed button in the Tab order, with no arrow-key handling", () => {
    render(<Control kind="toggles" />);
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);
    expect(buttons.every((b) => b.tabIndex === 0)).toBe(true);
    buttons[0]!.focus();
    fireEvent.keyDown(buttons[0]!, { key: "ArrowRight" });
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);
    expect(document.activeElement).toBe(buttons[0]);
  });
});
