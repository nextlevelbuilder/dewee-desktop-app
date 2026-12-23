import { describe, expect, it } from "vitest";
import { ClientError } from "./transport";
import { consoleNewWorkspaceUrl, consoleWorkspaceUrl, readWorkspaceListing, sameWorkspaceListing } from "./workspace-list";

const entry = (id: string, status: unknown, name: unknown = id) => ({ id, name, role: "owner", status });

describe("readWorkspaceListing", () => {
  it("tells workspaces that open now from ones to name only", () => {
    const raw = {
      workspaces: [
        entry("a", "not_ready", "Nhà Sách"),
        entry("b", "active"),
        entry("c", "suspended"),
        entry("d", "ready"),
        entry("e", "not_ready", 7),
      ],
    };
    expect(readWorkspaceListing(raw)).toEqual({
      open: [
        { id: "b", name: "b" },
        { id: "d", name: "d" },
      ],
      waiting: [
        { id: "a", name: "Nhà Sách", status: "not_ready" },
        { id: "c", name: "c", status: "suspended" },
        { id: "e", name: "", status: "not_ready" },
      ],
      empty: false,
    });
  });

  it("claims nothing about a status it does not know", () => {
    const raw = { workspaces: [entry("a", "setting_up"), entry("b", ""), entry("c", "ACTIVE")] };
    expect(readWorkspaceListing(raw)).toEqual({ open: [], waiting: [], empty: false });
  });

  it.each([
    ["null", null],
    ["text", "x"],
    ["a list", []],
    ["no id", { name: "A", status: "active" }],
    ["an id that is not text", entry(7 as unknown as string, "active")],
    ["an empty id", entry("", "active")],
    ["no status", { id: "a", name: "A" }],
    ["a status that is not text", entry("a", 1)],
  ])("cannot read an answer with a broken entry, wherever it is: %s", (_name, broken) => {
    for (const workspaces of [[broken], [broken, entry("b", "active")], [entry("b", "active"), broken]]) {
      expect(() => readWorkspaceListing({ workspaces })).toThrow(expect.objectContaining({ clientReason: "unexpected-answer" }));
    }
  });

  it("reads an entry without a name, or with an odd one", () => {
    const raw = { workspaces: [{ id: "a", status: "active" }, entry("b", "suspended", null)] };
    expect(readWorkspaceListing(raw)).toEqual({
      open: [{ id: "a", name: "" }],
      waiting: [{ id: "b", name: "", status: "suspended" }],
      empty: false,
    });
  });

  it("is empty only when the server sent a list with nothing in it", () => {
    expect(readWorkspaceListing({ workspaces: [] }).empty).toBe(true);
  });

  it("cannot read an answer without a list, which is not a list with nothing in it", () => {
    for (const raw of [null, undefined, "", {}, { workspaces: null }, { workspaces: {} }, { workspaces: "" }, []]) {
      const read = () => readWorkspaceListing(raw);
      expect(read).toThrow(ClientError);
      expect(read).toThrow(expect.objectContaining({ clientReason: "unexpected-answer", code: "UNAVAILABLE" }));
    }
  });
});

it("compares listings by what they say", () => {
  const read = (status: string) => readWorkspaceListing({ workspaces: [entry("a", status)] });
  expect(sameWorkspaceListing(read("not_ready"), read("not_ready"))).toBe(true);
  expect(sameWorkspaceListing(read("not_ready"), read("suspended"))).toBe(false);
  expect(sameWorkspaceListing(null, read("active"))).toBe(false);
  expect(sameWorkspaceListing(null, null)).toBe(true);
});

it("links to the console only when there is one, and keeps an id inside its path segment", () => {
  expect(consoleWorkspaceUrl("https://console.example", "ws_1")).toBe("https://console.example/workspaces/ws_1");
  expect(consoleWorkspaceUrl("https://console.example", "a/../b?c#d")).toBe("https://console.example/workspaces/a%2F..%2Fb%3Fc%23d");
  expect(consoleWorkspaceUrl("https://console.example", "..")).toBeNull();
  expect(consoleWorkspaceUrl(null, "ws_1")).toBeNull();
  expect(consoleNewWorkspaceUrl("https://console.example")).toBe("https://console.example/workspaces/setup?create=1");
  expect(consoleNewWorkspaceUrl(null)).toBeNull();
});
