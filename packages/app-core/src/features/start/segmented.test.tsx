// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Segmented as WorkSegmented } from "../work/parts";
import { Segmented } from "./segmented";

afterEach(cleanup);

type Choice = "comfortable" | "compact";
const OPTIONS = [
  { value: "comfortable" as const, label: "Comfortable" },
  { value: "compact" as const, label: "Compact" },
];

/** Every segmented control marks its selected option with the shared `seg-on` style. */
const marked = () => [...document.querySelectorAll(".seg-on")].map((el) => el.textContent);

function SettingsSegment() {
  const [value, setValue] = useState<Choice>("comfortable");
  return <Segmented label="Density" value={value} options={OPTIONS} onChange={setValue} />;
}

function WorkSegment({ role }: { role: "group" | "tablist" }) {
  const [value, setValue] = useState<Choice>("comfortable");
  return <WorkSegmented label="Density" value={value} options={OPTIONS} onChange={setValue} role={role} />;
}

describe("selected segment style", () => {
  it("Settings segments mark only the selected option", () => {
    render(<SettingsSegment />);
    expect(marked()).toEqual(["Comfortable"]);
    fireEvent.click(screen.getByRole("radio", { name: "Compact" }));
    expect(marked()).toEqual(["Compact"]);
  });

  it.each(["group", "tablist"] as const)("Inbox and Tasks segments (%s) use the same selected style", (role) => {
    render(<WorkSegment role={role} />);
    expect(marked()).toEqual(["Comfortable"]);
    const compact = screen.getByRole(role === "tablist" ? "tab" : "button", { name: "Compact" });
    fireEvent.click(compact);
    expect(marked()).toEqual(["Compact"]);
    // No inline override competes with the shared style.
    expect(compact.getAttribute("style")).toBeNull();
  });
});
