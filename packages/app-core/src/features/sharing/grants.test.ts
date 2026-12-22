import { NoAnswerError, RpcError, translate, type Vars } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { actionsLine, agentsLabel, scopeLine } from "../../screens/devices/grant-list";
import { grantMessages } from "../../screens/devices/grant-messages";
import { revokeFailure } from "../../screens/devices/revoke-flow";
import { readFailure } from "../../shared/read-failure";
import { createGrantHandlers, demoGrantRows } from "./demo";
import { canRevoke, type Grant, GrantListError, groupGrants, MAX_GRANT_AGENTS, revokeAnswer, toGrant, toGrantList } from "./grants";

const FUTURE = "2099-01-01T00:00:00Z";

const browser = (over: Record<string, unknown> = {}) => ({
  kind: "browser",
  id: "g1",
  device_id: "d1",
  agents: [{ id: "a1", name: "Sales Assistant" }],
  access: "read",
  sites: ["Shop.Example"],
  tab_only: false,
  scope_summary: "Read shop.example",
  expires_at: FUTURE,
  state: "active",
  ...over,
});

const desktop = (over: Record<string, unknown> = {}) => ({
  kind: "desktop",
  id: "g2",
  device_id: "d1",
  agent: { id: "a2", name: "Ops Agent" },
  mode: { access: "observe", presence: "background" },
  resource: "app:com.example.Ledger",
  actions: ["screen.capture"],
  session_id: "s1",
  scope_summary: "Observe Ledger",
  expires_at: FUTURE,
  state: "active",
  ...over,
});

describe("grant rows", () => {
  it("keeps a site on an IPv6 address, and nothing else in brackets", () => {
    expect(toGrant(browser({ sites: ["[::1]:8080", "[2001:DB8::1]"] }))).toMatchObject({ sites: ["[::1]:8080", "[2001:db8::1]"] });
    for (const site of ["::1", "[::1", "[shop.example]", "[]", "[::1]/x"]) expect(toGrant(browser({ sites: [site] })), site).toBeNull();
  });

  it("maps a browser row, normalising hosts and leaving ids out of what it names", () => {
    expect(toGrant(browser())).toEqual({
      kind: "browser",
      id: "g1",
      deviceId: "d1",
      agents: [{ id: "a1", name: "Sales Assistant" }],
      access: "read",
      sites: ["shop.example"],
      tabOnly: false,
      scopeSummary: "Read shop.example",
      expiresAt: new Date(FUTURE),
      state: "active",
    });
  });

  it("maps a desktop row and its resource", () => {
    expect(toGrant(desktop())).toMatchObject({
      kind: "desktop",
      agent: { name: "Ops Agent" },
      access: "observe",
      presence: "background",
      resource: { kind: "app", app: "com.example.Ledger" },
      actions: ["screen.capture"],
    });
    expect(toGrant(desktop({ resource: "desktop:d1" }))).toMatchObject({ resource: { kind: "desktop" } });
    expect(toGrant(desktop({ resource: "window:42" }))).toMatchObject({ resource: { kind: "other" } });
  });

  it.each<[string, Record<string, unknown>]>([
    ["no id", browser({ id: "" })],
    ["no device", browser({ device_id: undefined })],
    ["an unknown state", browser({ state: "paused" })],
    ["no expiry", browser({ expires_at: "soon" })],
    ["an unknown access", browser({ access: "write" })],
    ["agents that are not a list", browser({ agents: null })],
    ["an agent without a name", browser({ agents: [{ id: "a1" }] })],
    ["too many agents", browser({ agents: Array.from({ length: MAX_GRANT_AGENTS + 1 }, (_, i) => ({ id: `a${i}`, name: `A${i}` })) })],
    ["a site that is a URL", browser({ sites: ["https://shop.example/x"] })],
    ["sites that are not a list", browser({ sites: "shop.example" })],
    ["no tab_only flag", browser({ tab_only: "yes" })],
    ["no desktop agent", desktop({ agent: null })],
    ["an unknown presence", desktop({ mode: { access: "observe", presence: "sideways" } })],
    ["an empty app resource", desktop({ resource: "app:" })],
    ["an action that is not a string", desktop({ actions: ["screen.capture", 5] })],
    ["actions that are not a list", desktop({ actions: "screen.capture" })],
  ])("drops a known-kind row with %s", (_case, row) => {
    expect(toGrant(row)).toBeNull();
  });

  it("keeps a row of another kind read-only, with only an id and a device needed", () => {
    const other = toGrant({ kind: "printer", id: "x", device_id: "d1", state: "active", scope_summary: "Print" });
    expect(other).toEqual({ kind: "other", id: "x", deviceId: "d1", state: "active", scopeSummary: "Print" });
    expect(other && canRevoke(other)).toBe(false);
    expect(toGrant({ kind: "printer", id: "x" })).toBeNull();
    expect(toGrant({ id: "x", device_id: "d1" })).toBeNull();
  });

  it("allows revoking only an active grant of a known kind", () => {
    expect(canRevoke(toGrant(browser()) as Grant)).toBe(true);
    expect(canRevoke(toGrant(desktop()) as Grant)).toBe(true);
    expect(canRevoke(toGrant(browser({ state: "expired" })) as Grant)).toBe(false);
    expect(canRevoke(toGrant(desktop({ state: "revoked" })) as Grant)).toBe(false);
  });
});

describe("grant list envelope", () => {
  it("de-duplicates by id and counts unreadable rows, desktop ones apart", () => {
    const list = toGrantList({ grants: [browser(), browser({ access: "nope" }), desktop({ agent: null }), browser(), 7] });
    expect(list.grants.map((g) => g.id)).toEqual(["g1"]);
    expect(list.skipped).toBe(3);
    expect(list.skippedDesktop).toBe(1);
    expect(toGrantList({ grants: [] })).toEqual({ grants: [], skipped: 0, skippedDesktop: 0 });
  });

  it("throws on any other envelope, and on a list where nothing maps", () => {
    for (const payload of [null, [], [browser()], { items: [browser()] }, { grants: "x" }])
      expect(() => toGrantList(payload)).toThrow(GrantListError);
    expect(() => toGrantList({ grants: [{}, null] })).toThrow(GrantListError);
    expect(readFailure(new GrantListError("x"), "connected")).toEqual({ kind: "unreadable", retryable: false });
  });

  it("maps the demo fixtures: both kinds, another kind, and two malformed rows", () => {
    const list = toGrantList({ grants: demoGrantRows(0) });
    expect(list.grants.map((g) => g.kind)).toEqual(["browser", "desktop", "browser", "desktop", "other"]);
    expect(list.skipped).toBe(2);
    expect(list.skippedDesktop).toBe(0);
  });
});

describe("rows only the served contract has", () => {
  const t = (locale: "en" | "vi") => (key: keyof typeof grantMessages.en, vars?: Vars) => translate(grantMessages, locale, key, vars);

  it("keeps a grant whose agents no longer exist, so it can still be revoked", () => {
    const gone = toGrant(browser({ agents: [{ id: "a1", name: "" }] })) as Grant;
    expect(canRevoke(gone)).toBe(true);
    expect(agentsLabel(gone, t("en"))).toBe("An agent that no longer exists");
    expect(toGrant(browser({ agents: [] }))).not.toBeNull();
  });

  it("describes a folder grant by files, never by mouse and keyboard, and shows no folder id", () => {
    const folder = toGrant(
      desktop({ resource: "folder:fld-abc", mode: { access: "control", presence: "foreground" }, actions: ["files.list", "files.write"] }),
    ) as Grant;
    expect(scopeLine(folder, t("en"), "en")).toBe("Read and change files in one folder you picked");
    expect(scopeLine(folder, t("vi"), "vi")).toBe("Đọc và thay đổi tệp trong một thư mục bạn đã chọn");
    expect(folder.kind === "desktop" && actionsLine(folder.actions, t("en"))).toBe("Allowed: list files, change files");
  });
});

describe("revoke answer", () => {
  it("counts as done only when this grant comes back no longer active", () => {
    expect(revokeAnswer({ grant: browser({ state: "revoked" }) }, "g1")).toBe("revoked");
    expect(revokeAnswer({ grant: browser({ state: "active" }) }, "g1")).toBe("unknown");
    expect(revokeAnswer({ grant: browser({ id: "other", state: "revoked" }) }, "g1")).toBe("unknown");
    expect(revokeAnswer({ grant: { id: "g1" } }, "g1")).toBe("unknown");
    expect(revokeAnswer(undefined, "g1")).toBe("unknown");
  });

  it("is served by the fixture once per idempotency key, and refused without one", async () => {
    const h = createGrantHandlers([browser()]);
    const revoke = h["devices.grants.revoke"]!;
    await expect(Promise.resolve().then(() => revoke({ grantId: "g1" }, () => {}))).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    const first = await revoke({ grantId: "g1", idempotencyKey: "k1" }, () => {});
    expect(revokeAnswer(first, "g1")).toBe("revoked");
    expect(await revoke({ grantId: "g1", idempotencyKey: "k1" }, () => {})).toBe(first);
  });
});

describe("grant groups", () => {
  const grants = toGrantList({
    grants: [browser({ id: "a", device_id: "d2" }), desktop({ id: "b", device_id: "d1" }), browser({ id: "c", device_id: "gone" })],
  }).grants;
  const devices = [
    { id: "d1", name: "Mac" },
    { id: "d2", name: "Windows" },
  ];

  it("groups in device order, then devices the list does not name", () => {
    expect(groupGrants(grants, devices, true).map((g) => [g.deviceId, g.name, g.grants.map((x) => x.id)])).toEqual([
      ["d1", "Mac", ["b"]],
      ["d2", "Windows", ["a"]],
      ["gone", undefined, ["c"]],
    ]);
  });

  it("leaves desktop grants out unless the Computer Use switch is on", () => {
    expect(groupGrants(grants, devices, false).flatMap((g) => g.grants.map((x) => x.kind))).not.toContain("desktop");
  });
});

describe("localised scope", () => {
  const t = (locale: "en" | "vi") => (key: keyof typeof grantMessages.en, vars?: Record<string, string | number>) =>
    translate(grantMessages, locale, key, vars);

  it("composes a browser scope from its fields in both languages", () => {
    const g = toGrant(browser({ access: "control", sites: ["a.example", "b.example"], tab_only: true })) as Grant;
    expect(scopeLine(g, t("en"), "en")).toBe("Read and act on pages on a.example, b.example · one tab only");
    expect(scopeLine(g, t("vi"), "vi")).toBe("Đọc và thao tác trên trang trên a.example, b.example · chỉ một tab");
    expect(scopeLine(toGrant(browser({ sites: [] })) as Grant, t("en"), "en")).toBe("Read pages, no site listed");
  });

  it("composes a desktop scope and names only known actions", () => {
    const g = toGrant(desktop({ mode: { access: "control", presence: "foreground" }, resource: "desktop:d1" })) as Grant;
    expect(scopeLine(g, t("en"), "en")).toBe("Use the mouse and keyboard in the whole desktop, in the foreground");
    expect(scopeLine(g, t("vi"), "vi")).toBe("Dùng chuột và bàn phím trong toàn bộ màn hình, ở tiền cảnh");
    expect(toGrant(desktop({ actions: ["screen.capture", "teleport"] }))).toMatchObject({ actions: ["screen.capture", "teleport"] });
    expect(actionsLine(["screen.capture", "pointer.click", "telepathy.read", "constructor"], t("en"))).toBe(
      "Allowed: see the screen, click and 2 more",
    );
    expect(actionsLine(["telepathy.read"], t("vi"))).toBe("Được phép: 1 thao tác mà ứng dụng này chưa nhận ra");
    expect(actionsLine([], t("en"))).toBeNull();
  });

  it("describes a clipboard grant by what it may do with the clipboard", () => {
    const scope = (access: string, actions: string[], locale: "en" | "vi") =>
      scopeLine(
        toGrant(desktop({ mode: { access, presence: "foreground" }, resource: "desktop:d1", actions })) as Grant,
        t(locale),
        locale,
      );
    expect(scope("observe", ["clipboard.read"], "en")).toBe("Read the clipboard");
    expect(scope("observe", ["clipboard.read"], "vi")).toBe("Đọc bảng nhớ tạm");
    expect(scope("control", ["clipboard.write"], "en")).toBe("Change the clipboard");
    expect(scope("control", ["clipboard.write"], "vi")).toBe("Thay đổi bảng nhớ tạm");
    expect(scope("control", ["clipboard.read", "clipboard.write"], "en")).toBe("Read and change the clipboard");
    expect(scope("control", ["clipboard.read", "clipboard.write"], "vi")).toBe("Đọc và thay đổi bảng nhớ tạm");
    // Anything beside the clipboard keeps the wider words.
    expect(scope("control", ["clipboard.read", "pointer.click"], "en")).toBe(
      "Use the mouse and keyboard in the whole desktop, in the foreground",
    );
  });

  it("names every action of the server's version 1 table in both languages", () => {
    const served = [
      "displays.list",
      "screen.capture",
      "apps.list",
      "windows.list",
      "observe.wait",
      "clipboard.read",
      "pointer.move",
      "pointer.click",
      "pointer.drag",
      "pointer.scroll",
      "keyboard.type",
      "keyboard.key",
      "apps.open",
      "apps.focus",
      "windows.focus",
      "clipboard.write",
      "files.list",
      "files.read",
      "files.write",
    ];
    for (const action of served) {
      expect(actionsLine([action], t("en")), action).not.toMatch(/can’t name/);
      expect(actionsLine([action], t("vi")), action).not.toMatch(/chưa nhận ra/);
    }
    expect(actionsLine(["apps.open", "windows.focus", "pointer.drag"], t("en"))).toBe("Allowed: open apps, switch windows, drag");
  });

  it("counts one unnamed action in the singular", () => {
    expect(actionsLine(["telepathy.read"], t("en"))).toBe("Allowed: 1 action this app can’t name");
    expect(actionsLine(["telepathy.read", "teleport"], t("en"))).toBe("Allowed: 2 actions this app can’t name");
  });

  it("never shows the English scope_summary outside English", () => {
    const other = toGrant({ kind: "printer", id: "x", device_id: "d", scope_summary: "Print to the office printer" }) as Grant;
    expect(scopeLine(other, t("en"), "en")).toBe("Print to the office printer");
    expect(scopeLine(other, t("vi"), "vi")).toBe("Phiên bản ứng dụng này chưa mô tả được quyền này.");
    // A known kind never shows the summary, even in English.
    expect(scopeLine(toGrant(browser({ scope_summary: "SERVER TEXT" })) as Grant, t("en"), "en")).not.toContain("SERVER TEXT");
  });

  it("names the first agents, then a count", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, name: `Agent ${i}` }));
    expect(agentsLabel(toGrant(browser({ agents: many })) as Grant, t("en"))).toBe("Agent 0, Agent 1, Agent 2 and 2 more");
  });
});

describe("revoke failures", () => {
  const rpc = (code: string, retryable?: boolean) => new RpcError({ code, message: code, retryable });
  const kind = (err: unknown) => revokeFailure(err, "connected").kind;

  it("says not revoked only for a definite refusal", () => {
    expect(kind(rpc("PERMISSION_DENIED"))).toBe("denied");
    expect(kind(rpc("TENANT_ACCESS_REVOKED"))).toBe("denied");
    expect(kind(rpc("NOT_FOUND"))).toBe("gone");
    expect(kind(rpc("INVALID_REQUEST"))).toBe("final");
    expect(kind(rpc("UNAUTHENTICATED"))).toBe("signed-out");
    // The server's own flag says the revoke was not made.
    expect(kind(rpc("UNAVAILABLE", true))).toBe("busy");
  });

  it("treats anything that cannot say the revoke did not run as an unknown outcome", () => {
    for (const err of [
      new NoAnswerError(),
      new Error("network"),
      rpc("INTERNAL"),
      rpc("UNAVAILABLE"),
      rpc("IDEMPOTENCY_IN_PROGRESS"),
      rpc("IDEMPOTENCY_KEY_REUSED"),
      rpc("RATE_LIMITED"),
      rpc("SOMETHING_NEW"),
    ])
      expect(kind(err), String(err)).toBe("unknown");
  });
});
