// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadDockPins, type PinStorage, saveDockPins, useDockPersistence } from "./dock-persistence";
import { type DockApp, useDock } from "./mini-app-dock";
import { useSession } from "./session";

const kho: DockApp = { id: "kho", name: "Kho hàng", mono: "KHO", trust: "official", href: "/chat" };
const lich: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich", color: "oklch(0.5 0.14 250)" };

function memory(): PinStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("dock pin storage", () => {
  it("round-trips pins per workspace", () => {
    const s = memory();
    saveDockPins("w1", [kho, lich], s);
    expect(loadDockPins("w1", s)).toEqual([kho, lich]);
    expect(loadDockPins("w2", s)).toBeNull();
  });

  it("drops entries that are malformed or point outside the app", () => {
    const s = memory();
    s.setItem(
      "dewee.dock.v1.w1",
      JSON.stringify([
        kho,
        { ...lich, href: "https://evil.example/" },
        { ...lich, href: "//evil.example/" },
        { ...lich, trust: "verified" },
        { ...lich, id: "" },
        { ...lich, iconUrl: "javascript:alert(1)", color: "red;background:url(x)" },
        "nope",
      ]),
    );
    const pins = loadDockPins("w1", s);
    expect(pins?.map((p) => p.id)).toEqual(["kho", "lich"]);
    expect(pins?.[1]).not.toHaveProperty("iconUrl");
    expect(pins?.[1]).not.toHaveProperty("color");
  });

  it("treats unreadable or failing storage as nothing saved", () => {
    const s = memory();
    s.setItem("dewee.dock.v1.w1", "{not json");
    expect(loadDockPins("w1", s)).toBeNull();
    s.setItem("dewee.dock.v1.w1", JSON.stringify({ apps: [] }));
    expect(loadDockPins("w1", s)).toBeNull();
    const throwing: PinStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadDockPins("w1", throwing)).toBeNull();
    expect(() => saveDockPins("w1", [kho], throwing)).not.toThrow();
    expect(loadDockPins("w1", null)).toBeNull();
  });
});

function Persist() {
  useDockPersistence(useSession((s) => s.workspace?.id ?? null));
  return null;
}

describe("useDockPersistence", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useDock.setState({ apps: [] });
    useSession.setState({ workspace: { id: "w1", name: "One" }, switchingTo: null });
  });
  afterEach(cleanup);

  it("restores saved pins and saves changes for the open workspace", () => {
    saveDockPins("w1", [lich]);
    render(<Persist />);
    expect(useDock.getState().apps).toEqual([lich]);
    act(() => useDock.getState().setApps([lich, kho]));
    expect(loadDockPins("w1")).toEqual([lich, kho]);
  });

  it("never writes the emptied dock of a switch to either workspace", () => {
    saveDockPins("w1", [kho]);
    render(<Persist />);
    act(() => {
      useSession.setState({ switchingTo: { id: "w2", name: "Two" } });
      useDock.getState().setApps([]);
    });
    act(() => useSession.setState({ workspace: { id: "w2", name: "Two" }, switchingTo: null }));
    expect(loadDockPins("w1")).toEqual([kho]);
    expect(loadDockPins("w2")).toBeNull();
    act(() => useDock.getState().setApps([lich]));
    expect(loadDockPins("w2")).toEqual([lich]);
    expect(loadDockPins("w1")).toEqual([kho]);
  });

  it("brings the pins back when a switch fails", () => {
    saveDockPins("w1", [kho]);
    render(<Persist />);
    act(() => {
      useSession.setState({ switchingTo: { id: "w2", name: "Two" } });
      useDock.getState().setApps([]);
    });
    act(() => useSession.setState({ switchingTo: null }));
    expect(useDock.getState().apps).toEqual([kho]);
  });

  it("does not save while signed out", () => {
    render(<Persist />);
    act(() => useSession.setState({ workspace: null }));
    act(() => useDock.getState().setApps([kho]));
    expect(window.localStorage.length).toBe(0);
  });
});
