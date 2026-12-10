// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadDockPins, type PinStorage, pinKey, resolvePins, saveDockPins, useDockPersistence } from "./dock-persistence";
import { type DockApp, useDock } from "./mini-app-dock";
import { useSession } from "./session";

const kho: DockApp = { id: "kho", name: "Kho hàng", mono: "KHO", trust: "official", href: "/chat" };
const lich: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich", color: "oklch(0.5 0.14 250)" };
const brain: DockApp = { id: "agentbrain", name: "AgentBrain", mono: "AB", trust: "community", href: "/apps/agentbrain" };
const CATALOG = [kho, lich, brain];

const scope = (server: string | null, user: string | null, workspace: string | null) => ({
  server,
  user: user ? { id: user, name: user } : null,
  workspace: workspace ? { id: workspace, name: workspace } : null,
});
const W1 = pinKey(scope("srv-a", "u1", "w1")) as string;

function memory(): PinStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("dock pin key", () => {
  it("needs the server, the principal and the workspace", () => {
    expect(pinKey(scope(null, "u1", "w1"))).toBeNull();
    expect(pinKey(scope("srv-a", null, "w1"))).toBeNull();
    expect(pinKey(scope("srv-a", "u1", null))).toBeNull();
    const keys = new Set([W1, pinKey(scope("srv-b", "u1", "w1")), pinKey(scope("srv-a", "u2", "w1")), pinKey(scope("srv-a", "u1", "w2"))]);
    expect(keys.size).toBe(4);
    // Separators inside ids cannot make two scopes collide.
    expect(pinKey(scope("a|b", "c", "d"))).not.toBe(pinKey(scope("a", "b|c", "d")));
  });
});

describe("dock pin storage", () => {
  it("stores only ids and order", () => {
    const s = memory();
    saveDockPins(W1, ["lich", "kho"], s);
    expect(JSON.parse(s.data.get(W1) ?? "")).toEqual(["lich", "kho"]);
    expect(loadDockPins(W1, s)).toEqual(["lich", "kho"]);
    expect(loadDockPins(pinKey(scope("srv-a", "u2", "w1")) as string, s)).toBeNull();
  });

  it("keeps only well-formed ids, once each", () => {
    const s = memory();
    s.setItem(W1, JSON.stringify(["kho", "", 7, { id: "lich" }, "kho", "x".repeat(81), "lich"]));
    expect(loadDockPins(W1, s)).toEqual(["kho", "lich"]);
  });

  it("treats unreadable or failing storage as nothing saved", () => {
    const s = memory();
    s.setItem(W1, "{not json");
    expect(loadDockPins(W1, s)).toBeNull();
    s.setItem(W1, JSON.stringify({ apps: [] }));
    expect(loadDockPins(W1, s)).toBeNull();
    const throwing: PinStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadDockPins(W1, throwing)).toBeNull();
    expect(() => saveDockPins(W1, ["kho"], throwing)).not.toThrow();
    expect(loadDockPins(W1, null)).toBeNull();
  });

  it("takes name, icon and trust from the catalog and drops apps it no longer lists", () => {
    const revoked = ["agentbrain", "gone", "kho"];
    expect(resolvePins(revoked, CATALOG)).toEqual([brain, kho]);
    expect(resolvePins(revoked, [kho])).toEqual([kho]);
  });
});

function Persist() {
  useDockPersistence();
  return null;
}

describe("useDockPersistence", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useDock.setState({ apps: [], activeId: null, installed: CATALOG });
    useSession.setState({ ...scope("srv-a", "u1", "w1"), switchingTo: null });
  });
  afterEach(cleanup);

  it("restores saved pins from the catalog and saves changes for the open scope", () => {
    saveDockPins(W1, ["lich", "agentbrain"]);
    render(<Persist />);
    expect(useDock.getState().apps).toEqual([lich, brain]);
    act(() => useDock.getState().setApps([lich, kho]));
    expect(loadDockPins(W1)).toEqual(["lich", "kho"]);
  });

  it("ignores the old format that carried names and trust", () => {
    window.localStorage.setItem("dewee.dock.v1.w1", JSON.stringify([{ ...brain, trust: "official" }]));
    useDock.setState({ apps: [kho] });
    render(<Persist />);
    expect(useDock.getState().apps).toEqual([kho]);
  });

  it("neither restores nor saves until the installed catalog is known", () => {
    saveDockPins(W1, ["lich"]);
    useDock.setState({ installed: null, apps: [kho] });
    render(<Persist />);
    expect(useDock.getState().apps).toEqual([kho]);
    act(() => useDock.getState().setApps([]));
    expect(loadDockPins(W1)).toEqual(["lich"]);
    act(() => useDock.getState().setInstalled([kho])); // lich was uninstalled meanwhile
    expect(useDock.getState().apps).toEqual([]);
    expect(loadDockPins(W1)).toEqual(["lich"]);
  });

  it("keeps another user's pins out of this user's dock", () => {
    saveDockPins(W1, ["lich"]);
    useSession.setState(scope("srv-a", "u2", "w1"));
    useDock.setState({ apps: [kho] });
    render(<Persist />);
    expect(useDock.getState().apps).toEqual([kho]);
    act(() => useDock.getState().setApps([brain]));
    expect(loadDockPins(W1)).toEqual(["lich"]);
    expect(loadDockPins(pinKey(scope("srv-a", "u2", "w1")) as string)).toEqual(["agentbrain"]);
  });

  it("never writes the emptied dock of a switch to either workspace", () => {
    const W2 = pinKey(scope("srv-a", "u1", "w2")) as string;
    saveDockPins(W1, ["kho"]);
    render(<Persist />);
    act(() => {
      useSession.setState({ switchingTo: { id: "w2", name: "Two" } });
      useDock.getState().setApps([]);
    });
    act(() => useSession.setState({ workspace: { id: "w2", name: "Two" }, switchingTo: null }));
    expect(loadDockPins(W1)).toEqual(["kho"]);
    expect(loadDockPins(W2)).toBeNull();
    act(() => useDock.getState().setApps([lich]));
    expect(loadDockPins(W2)).toEqual(["lich"]);
    expect(loadDockPins(W1)).toEqual(["kho"]);
  });

  it("brings the pins back when a switch fails", () => {
    saveDockPins(W1, ["kho"]);
    render(<Persist />);
    act(() => {
      useSession.setState({ switchingTo: { id: "w2", name: "Two" } });
      useDock.getState().setApps([]);
    });
    act(() => useSession.setState({ switchingTo: null }));
    expect(useDock.getState().apps).toEqual([kho]);
  });

  it("does not save while signed out or without a known server", () => {
    render(<Persist />);
    act(() => useSession.setState({ user: null, workspace: null }));
    act(() => useDock.getState().setApps([kho]));
    act(() => useSession.setState({ ...scope(null, "u1", "w1") }));
    act(() => useDock.getState().setApps([lich]));
    expect(window.localStorage.length).toBe(0);
  });
});
