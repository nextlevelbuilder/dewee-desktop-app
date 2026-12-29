import { describe, expect, it, vi } from "vitest";
import { DEMO_CAPABILITIES, type FeatureId, KEPT_FEATURE_IDS } from "./capabilities";
import { ClientError, NoAnswerError, RpcError, type Transport } from "./index";
import {
  type CapabilitySource,
  createServerCapabilities,
  LEGACY_FEATURES,
  parseCapabilityRead,
  RECHECK_GAP_MS,
  recheckOnRefusal,
  resolveFeature,
  SERVER_ENTRIES,
  type ServerFeatures,
  takesWorkspaceControls,
} from "./server-capabilities";

const ALL_IDS = Object.keys(DEMO_CAPABILITIES) as FeatureId[];
const CHAT = ["chat", "agents", "sessions"] as const;

/** A read answer with these entry states; `group.child` is reported under the group's `children`. */
const answer = (states: Record<string, string>) => {
  const features: Record<string, { state?: string; children?: Record<string, { state: string }> }> = {};
  for (const [name, state] of Object.entries(states)) {
    const [group = name, child] = name.split(".");
    features[group] ??= {};
    const entry = features[group];
    if (child) entry.children = { ...entry.children, [child]: { state } };
    else entry.state = state;
  }
  return { contract_version: "2026-12-02", features };
};

const features = (states: Record<string, string>): ServerFeatures => parseCapabilityRead(answer(states)) ?? {};

/** A relay error as the web BFF carries it (`relayCode`). */
const webError = (code: string, relayCode: string) => new RpcError({ code, message: "", details: { relayCode } });
/** The same as the desktop host carries it (`relay_code`). */
const hostError = (code: string, relayCode: string, status: number) =>
  new RpcError({ code, message: "", details: { relay_code: relayCode, status } });

interface Deferred {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  signal: AbortSignal;
  fresh: boolean;
}

/** A capability source whose reads the test answers one by one. */
function source(initial: string | null = "u1|ws1") {
  let scope = initial;
  const reads: Deferred[] = [];
  const src: CapabilitySource = {
    scope: () => scope,
    read: (signal, fresh) =>
      new Promise((resolve, reject) => {
        reads.push({ resolve, reject, signal, fresh });
      }),
  };
  return {
    src,
    reads,
    setScope(next: string | null) {
      scope = next;
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("capability read parsing", () => {
  it("takes the reported groups and refuses anything that is not a read", () => {
    expect(features({ chat: "on", work: "unsupported" })).toEqual({ chat: "on", work: "unsupported" });
    for (const raw of [null, "x", [], {}, { features: [] }, { features: "on" }]) expect(parseCapabilityRead(raw)).toBeNull();
  });

  it("reads child entries only under their group's children", () => {
    expect(
      parseCapabilityRead({ features: { chat: { state: "on", children: { pins: { state: "on" }, widgets: "on", odd: {} } } } }),
    ).toEqual({
      chat: "on",
      "chat.pins": "on",
      "chat.odd": "unsupported",
    });
    // A dotted top-level name is not a child entry, whatever it says.
    expect(parseCapabilityRead({ features: { chat: { state: "on" }, "chat.pins": { state: "on" } } })).toEqual({ chat: "on" });
  });

  it("counts a state this client does not know as unsupported, and skips entries that are not objects", () => {
    expect(parseCapabilityRead({ features: { chat: { state: "enabled" }, work: "on", usage: { state: 1 } } })).toEqual({
      chat: "unsupported",
      usage: "unsupported",
    });
  });
});

/**
 * The server entries of every kept design feature, as the keep-all plan's capability table
 * names them (`plans/261202-0806-keep-all-design-features/plan.md`). The child names are
 * proposals the server does not report yet.
 */
const KEPT_ENTRIES: Readonly<Record<string, readonly string[]>> = {
  "tls-server-trust": ["tls_server_trust"],
  "apps-isolated": ["packages.entry"],
  "apps-community": ["packages.catalog"],
  "apps-business": ["sources.google"],
  "widget-refund": ["work.approvals", "work.refund_adapter"],
  "room-pins": ["chat.pins"],
  "room-widgets": ["chat.widgets"],
  "apps-host": ["packages.install"],
  "agent-commands": ["agents.commands"],
  "extension-commands": ["packages.commands"],
  "channel-bridge": ["chat.room_links"],
  "undo-send": ["chat.retract"],
  "undo-accept": ["work.accept_revert"],
  "approval-amend": ["work.approval_amend"],
  "task-pause": ["work.task_pause"],
  "task-templates": ["work.task_templates"],
  "work-metrics": ["usage.work_metrics"],
  "knowledge-write": ["knowledge.document_create"],
  "knowledge-drive": ["connectors.google_drive"],
  "agent-admin": ["agents"],
  "audit-export": ["activity.export"],
  "approval-policy": ["policy.agent_approvals"],
  search: ["search"],
  "crash-reports": ["diagnostics.crash_reports"],
  "member-roles": ["members.roles"],
  "spend-caps": ["usage.caps", "usage.caps_write"],
};

/** Every entry `entries` needs on: each entry and the group of each child entry. */
const withGroups = (entries: readonly string[]) => [
  ...new Set(entries.flatMap((e) => (e.includes(".") ? [e.split(".")[0] ?? e, e] : [e]))),
];

describe("operations known by the contract version", () => {
  const read = (contract_version?: unknown) => parseCapabilityRead({ contract_version, features: { collab: { state: "on" } } })!;

  it("takes room updates from a new enough server only", () => {
    expect(resolveFeature("room-settings", read("2026-12-29"))).toEqual({ availability: "live" });
    expect(resolveFeature("room-settings", read("2027-01-04"))).toEqual({ availability: "live" });
    for (const version of ["2026-12-28", undefined, "newest", 20261229]) {
      expect(resolveFeature("room-settings", read(version))).toEqual({ availability: "gated", reason: "unsupported" });
    }
  });
});

describe("the kept design features", () => {
  it("each have an id, and each id maps to the server entries the plan names", () => {
    expect([...KEPT_FEATURE_IDS].sort()).toEqual(Object.keys(KEPT_ENTRIES).sort());
    for (const id of KEPT_FEATURE_IDS) expect(SERVER_ENTRIES[id], id).toEqual(KEPT_ENTRIES[id]);
  });

  it("stay gated until the server reports every entry they need, then go live", () => {
    // Adding a document alone does not need its group on; it has its own test below.
    for (const id of KEPT_FEATURE_IDS.filter((id) => id !== "knowledge-write")) {
      const needs = withGroups(KEPT_ENTRIES[id] ?? []);
      const all = Object.fromEntries(needs.map((name) => [name, "on"]));
      expect(resolveFeature(id, features(all)), id).toEqual({ availability: "live" });
      expect(resolveFeature(id, features({})), id).toEqual({ availability: "gated", reason: "unsupported" });
      for (const name of needs) {
        // Not reported, or reported anything but on: gated either way.
        const { [name]: _missing, ...rest } = all;
        expect(resolveFeature(id, features(rest)), `${id} without ${name}`).toEqual({ availability: "gated", reason: "unsupported" });
        expect(resolveFeature(id, features({ ...all, [name]: "off" })), `${id} with ${name} off`).toEqual({
          availability: "gated",
          reason: "off",
        });
      }
    }
  });
});

describe("resolving an id from a read", () => {
  it("turns chat, agents and conversations on only when the chat group is on", () => {
    for (const id of CHAT) expect(resolveFeature(id, features({ chat: "on" }))).toEqual({ availability: "live" });
    const cases: Array<[string, string]> = [
      ["off", "off"],
      ["forbidden", "forbidden"],
      ["scope_required", "scope-required"],
      ["unsupported", "unsupported"],
    ];
    for (const [state, reason] of cases)
      for (const id of CHAT) expect(resolveFeature(id, features({ chat: state }))).toEqual({ availability: "gated", reason });
    // An older server that reports no chat group at all.
    expect(resolveFeature("chat", features({ work: "on" }))).toEqual({ availability: "gated", reason: "unsupported" });
  });

  it("turns the Usage screen on only when the usage group is on, and explains why not", () => {
    expect(resolveFeature("usage", features({ chat: "on", usage: "on" }))).toEqual({ availability: "live" });
    const cases: Array<[string, string]> = [
      ["off", "off"],
      ["forbidden", "forbidden"],
      ["scope_required", "scope-required"],
      ["unsupported", "unsupported"],
    ];
    for (const [state, reason] of cases)
      expect(resolveFeature("usage", features({ chat: "on", usage: state }))).toEqual({ availability: "gated", reason });
    // The chat group alone, or an older server that reports no usage group.
    expect(resolveFeature("usage", features({ chat: "on" }))).toEqual({ availability: "gated", reason: "unsupported" });
  });

  it("turns the Knowledge screen on only when the knowledge group is on, and explains why not", () => {
    expect(resolveFeature("knowledge", features({ chat: "on", knowledge: "on" }))).toEqual({ availability: "live" });
    const cases: Array<[string, string]> = [
      ["off", "off"],
      ["forbidden", "forbidden"],
      ["scope_required", "scope-required"],
      ["unsupported", "unsupported"],
    ];
    for (const [state, reason] of cases)
      expect(resolveFeature("knowledge", features({ chat: "on", knowledge: state }))).toEqual({ availability: "gated", reason });
    expect(resolveFeature("knowledge", features({ chat: "on" }))).toEqual({ availability: "gated", reason: "unsupported" });
    // The read group does not turn the writes on.
    expect(resolveFeature("knowledge-write", features({ knowledge: "on" })).availability).toBe("gated");
  });

  it("turns the Audit log on only when the activity group is on, and the Connectors screen only when the connectors group is on", () => {
    const pairs: Array<[FeatureId, string]> = [
      ["audit", "activity"],
      ["plugins", "connectors"],
    ];
    const cases: Array<[string, string]> = [
      ["off", "off"],
      ["forbidden", "forbidden"],
      ["scope_required", "scope-required"],
      ["unsupported", "unsupported"],
    ];
    for (const [id, group] of pairs) {
      expect(resolveFeature(id, features({ chat: "on", [group]: "on" })), id).toEqual({ availability: "live" });
      for (const [state, reason] of cases)
        expect(resolveFeature(id, features({ chat: "on", [group]: state })), `${id} ${state}`).toEqual({ availability: "gated", reason });
      expect(resolveFeature(id, features({ chat: "on" })), id).toEqual({ availability: "gated", reason: "unsupported" });
    }
    // Neither group turns the other screen on, and the activity read does not turn export on.
    expect(resolveFeature("audit", features({ connectors: "on" })).availability).toBe("gated");
    expect(resolveFeature("plugins", features({ activity: "on" })).availability).toBe("gated");
    expect(resolveFeature("audit-export", features({ activity: "on" })).availability).toBe("gated");
  });

  it("turns approvals, tasks and the Inbox on only when the work group is on, and team tasks only with its teams entry", () => {
    for (const id of ["approvals", "tasks", "inbox"] as const) {
      expect(resolveFeature(id, features({ chat: "on", work: "on" })), id).toEqual({ availability: "live" });
      const cases: Array<[string, string]> = [
        ["off", "off"],
        ["forbidden", "forbidden"],
        ["scope_required", "scope-required"],
        ["unsupported", "unsupported"],
      ];
      for (const [state, reason] of cases)
        expect(resolveFeature(id, features({ chat: "on", work: state })), `${id} ${state}`).toEqual({ availability: "gated", reason });
      expect(resolveFeature(id, features({ chat: "on" })), id).toEqual({ availability: "gated", reason: "unsupported" });
    }
    // Team task reads need team management: a member without it sees the work group alone.
    expect(resolveFeature("team-tasks", features({ work: "on", "work.teams": "forbidden" }))).toEqual({
      availability: "gated",
      reason: "forbidden",
    });
    expect(resolveFeature("team-tasks", features({ work: "on" })).availability).toBe("gated");
    expect(resolveFeature("team-tasks", features({ work: "on", "work.teams": "on" }))).toEqual({ availability: "live" });
    // The stop control has no client route: the served-false child never turns anything on.
    expect(resolveFeature("task-pause", features({ work: "on", "work.task_stop": "unsupported" })).availability).toBe("gated");
  });

  it("turns rooms and direct messages on with collab, and agents only with the agent adapter", () => {
    for (const id of ["rooms", "direct-messages"] as const) {
      expect(resolveFeature(id, features({ collab: "on" })), id).toEqual({ availability: "live" });
      expect(resolveFeature(id, features({ chat: "on" })), id).toEqual({ availability: "gated", reason: "unsupported" });
      expect(resolveFeature(id, features({ collab: "off" })), id).toEqual({ availability: "gated", reason: "off" });
      expect(resolveFeature(id, features({ collab: "forbidden" })), id).toEqual({ availability: "gated", reason: "forbidden" });
      expect(resolveFeature(id, features({ collab: "scope_required" })), id).toEqual({ availability: "gated", reason: "scope-required" });
      expect(resolveFeature(id, LEGACY_FEATURES).availability, id).toBe("gated");
    }
    expect(resolveFeature("room-agents", features({ collab: "on", "collab.agent_adapter": "on" }))).toEqual({ availability: "live" });
    expect(resolveFeature("room-agents", features({ collab: "on" }))).toEqual({ availability: "gated", reason: "unsupported" });
    expect(resolveFeature("room-agents", features({ collab: "on", "collab.agent_adapter": "off" }))).toEqual({
      availability: "gated",
      reason: "off",
    });
    expect(resolveFeature("room-agents", features({ collab: "off", "collab.agent_adapter": "on" }))).toEqual({
      availability: "gated",
      reason: "off",
    });
    expect(resolveFeature("room-agents", features({ "collab.agent_adapter": "on" }))).toEqual({
      availability: "gated",
      reason: "unsupported",
    });
    expect(resolveFeature("room-agents", LEGACY_FEATURES).availability).toBe("gated");
  });

  it("keeps every id without a wired client route gated whatever the server reports", () => {
    const everything = features({
      chat: "on",
      work: "on",
      usage: "on",
      knowledge: "on",
      activity: "on",
      connectors: "on",
      collab: "on",
      "collab.agent_adapter": "on",
    });
    const unwired = ALL_IDS.filter((id) => !SERVER_ENTRIES[id]);
    expect(unwired).toContain("shared-rooms");
    for (const id of unwired) expect(resolveFeature(id, everything).availability, id).toBe("gated");
  });

  it("never turns a kept id on from its group flag alone", () => {
    const groups = features({ chat: "on", work: "on", usage: "on", knowledge: "on", activity: "on", connectors: "on", members: "on" });
    for (const id of KEPT_FEATURE_IDS) expect(resolveFeature(id, groups), id).toEqual({ availability: "gated", reason: "unsupported" });
  });

  it("needs a child entry and its group, and every entry an id names", () => {
    expect(resolveFeature("room-pins", features({ chat: "on", "chat.pins": "on" }))).toEqual({ availability: "live" });
    expect(resolveFeature("room-pins", features({ chat: "off", "chat.pins": "on" }))).toEqual({ availability: "gated", reason: "off" });
    expect(resolveFeature("room-pins", features({ "chat.pins": "on" })).availability).toBe("gated");
    // A write control needs its own entry: the cap read alone does not enable cap edits.
    expect(resolveFeature("spend-caps", features({ usage: "on", "usage.caps": "on" }))).toEqual({
      availability: "gated",
      reason: "unsupported",
    });
    expect(resolveFeature("spend-caps", features({ usage: "on", "usage.caps": "on", "usage.caps_write": "on" })).availability).toBe("live");
    expect(resolveFeature("member-roles", features({ members: "on" })).availability).toBe("gated");
  });

  it("turns the run status read on only when the server reports its own entry", () => {
    expect(resolveFeature("run-status", features({ chat: "on", "chat.run_status": "on" }))).toEqual({ availability: "live" });
    // The chat group alone, as every server reports today, leaves it off.
    expect(resolveFeature("run-status", features({ chat: "on" }))).toEqual({ availability: "gated", reason: "unsupported" });
    expect(resolveFeature("run-status", features({ chat: "on", "chat.run_status": "off" }))).toEqual({
      availability: "gated",
      reason: "off",
    });
    expect(resolveFeature("run-status", features({ chat: "off", "chat.run_status": "on" }))).toEqual({
      availability: "gated",
      reason: "off",
    });
    // An older server without the capability read gets the legacy chat map, which never includes it.
    expect(resolveFeature("run-status", LEGACY_FEATURES).availability).toBe("gated");
    expect(KEPT_FEATURE_IDS).not.toContain("run-status");
  });

  it("shows desktop grants only when the read's top-level computer_use switch is on", () => {
    const read = (extra: Record<string, unknown>) => parseCapabilityRead({ ...answer({ chat: "on" }), ...extra }) ?? {};
    expect(resolveFeature("desktop-grants", read({ computer_use: { state: "on" } }))).toEqual({ availability: "live" });
    expect(resolveFeature("desktop-grants", read({ computer_use: { state: "off", reason: "client_unavailable" } }))).toEqual({
      availability: "gated",
      reason: "off",
    });
    // Missing, not an object, or a state this client does not know: off.
    for (const extra of [{}, { computer_use: "on" }, { computer_use: null }, { computer_use: { state: "maybe" } }])
      expect(resolveFeature("desktop-grants", read(extra)).availability, JSON.stringify(extra)).toBe("gated");
    // A `features` group of the same name is not the switch, and cannot stand in for it.
    const nested = { contract_version: "2026-12-02", features: { chat: { state: "on" }, computer_use: { state: "on" } } };
    expect(resolveFeature("desktop-grants", parseCapabilityRead(nested) ?? {}).availability).toBe("gated");
    expect(resolveFeature("desktop-grants", parseCapabilityRead({ ...nested, computer_use: { state: "off" } }) ?? {})).toEqual({
      availability: "gated",
      reason: "off",
    });
    expect(resolveFeature("desktop-grants", LEGACY_FEATURES).availability).toBe("gated");
  });

  it("keeps desktop grants on the Computer Use switch, and devices and their grants on the devices group", () => {
    expect(SERVER_ENTRIES["desktop-grants"]).toEqual(SERVER_ENTRIES["computer-use"]);
    expect(DEMO_CAPABILITIES["desktop-grants"]).toBe("dark");
    expect(DEMO_CAPABILITIES["device-grants"]).toBe("dark");
    const on = parseCapabilityRead({ ...answer({ chat: "on" }), computer_use: { state: "on" } }) ?? {};
    for (const id of ["devices", "device-grants"] as const) {
      const group = (state: string) => resolveFeature(id, parseCapabilityRead(answer({ devices: state })) ?? {});
      expect(group("on"), id).toEqual({ availability: "live" });
      expect(group("scope_required"), id).toEqual({ availability: "gated", reason: "scope-required" });
      expect(group("off"), id).toEqual({ availability: "gated", reason: "off" });
      expect(group("forbidden"), id).toEqual({ availability: "gated", reason: "forbidden" });
      // Neither the Computer Use switch nor a server without the group turns it on.
      expect(resolveFeature(id, on).availability, id).toBe("gated");
      expect(resolveFeature(id, LEGACY_FEATURES).availability, id).toBe("gated");
    }
  });

  it("opens the Workbench on the devbox entry alone, and never the coding session boards", () => {
    const read = (states: Record<string, string>) => parseCapabilityRead(answer(states)) ?? {};
    expect(resolveFeature("workbench", read({ devbox: "on" }))).toEqual({ availability: "live" });
    expect(resolveFeature("workbench", read({ devbox: "scope_required" }))).toEqual({ availability: "gated", reason: "scope-required" });
    expect(resolveFeature("workbench", read({ devbox: "forbidden" }))).toEqual({ availability: "gated", reason: "forbidden" });
    // A server with DevBoxes off, or without them, leaves the entry out.
    expect(resolveFeature("workbench", read({ chat: "on" }))).toEqual({ availability: "gated", reason: "unsupported" });
    expect(resolveFeature("workbench", LEGACY_FEATURES).availability).toBe("gated");
    expect(resolveFeature("workbench-session", read({ chat: "on", devbox: "on" })).availability).toBe("gated");
    expect(DEMO_CAPABILITIES.workbench).toBe("dark");
    expect(DEMO_CAPABILITIES["workbench-session"]).toBe("dark");
  });

  it("explains what the person cannot change before what they can", () => {
    const pins = (group: string, child: string) => resolveFeature("room-pins", features({ chat: group, "chat.pins": child })).reason;
    expect(pins("scope_required", "off")).toBe("off");
    expect(pins("forbidden", "scope_required")).toBe("scope-required");
    expect(pins("forbidden", "unsupported")).toBe("unsupported");
  });

  it("never resolves any id to demo", () => {
    const everything = Object.fromEntries(Object.values(SERVER_ENTRIES).flatMap((names) => (names ?? []).map((n) => [n, "on"])));
    const all = features({ ...everything, chat: "on", work: "on", usage: "on", packages: "on", connectors: "on", agents: "on" });
    for (const id of ALL_IDS) expect(["live", "gated"]).toContain(resolveFeature(id, all).availability);
  });
});

describe("the task stop and its scope", () => {
  const read = (work: string, stop?: string) =>
    parseCapabilityRead({ features: { work: { state: work, ...(stop ? { children: { task_stop: { state: stop } } } : {}) } } })!;

  it.each([
    ["on", "on", "live", undefined, true],
    ["on", "scope_required", "gated", "scope-required", true],
    ["on", "forbidden", "gated", "forbidden", false],
    ["on", "off", "gated", "off", false],
    ["on", "unsupported", "gated", "unsupported", false],
    ["on", undefined, "gated", "unsupported", false],
    ["scope_required", "on", "gated", "scope-required", false],
  ] as const)("with work %s and task_stop %s is %s (%s), scope asked: %s", (work, stop, availability, reason, asked) => {
    const features = read(work, stop);
    expect(resolveFeature("task-stop", features)).toEqual(reason ? { availability, reason } : { availability });
    expect(takesWorkspaceControls(features)).toBe(asked);
  });
});

describe("connected sources (apps-business)", () => {
  /** The capability read exactly as the relay serializes the `sources` group. */
  const server = (sources: unknown) => parseCapabilityRead({ contract_version: "2026-12-02", features: { sources } }) ?? {};

  it("is live only when the group and its google child are on", () => {
    expect(resolveFeature("apps-business", server({ state: "on", children: { google: { state: "on" } } }))).toEqual({
      availability: "live",
    });
  });

  it("follows the group when the server turned it off, lacks the scope or predates it", () => {
    expect(resolveFeature("apps-business", server({ state: "off", reason: "client_unavailable" }))).toEqual({
      availability: "gated",
      reason: "off",
    });
    expect(resolveFeature("apps-business", server({ state: "scope_required", reason: "scope_required" }))).toEqual({
      availability: "gated",
      reason: "scope-required",
    });
    expect(resolveFeature("apps-business", server({ state: "unsupported", reason: "unsupported" }))).toEqual({
      availability: "gated",
      reason: "unsupported",
    });
    expect(resolveFeature("apps-business", parseCapabilityRead({ contract_version: "2026-12-02", features: {} }) ?? {})).toEqual({
      availability: "gated",
      reason: "unsupported",
    });
  });

  it("stays gated when the group is on but its google child is off or missing", () => {
    expect(resolveFeature("apps-business", server({ state: "on", children: { google: { state: "off" } } }))).toEqual({
      availability: "gated",
      reason: "off",
    });
    expect(resolveFeature("apps-business", server({ state: "on" }))).toEqual({ availability: "gated", reason: "unsupported" });
  });
});

describe("the Computer Use switch", () => {
  const read = (extra: Record<string, unknown>) => ({ contract_version: "2026-12-02", features: { chat: { state: "on" } }, ...extra });

  it("is read beside the features, as the server reports it", () => {
    const on = parseCapabilityRead(read({ computer_use: { state: "on" } }));
    expect(on).toEqual({ chat: "on", computer_use: "on" });
    expect(resolveFeature("computer-use", on ?? {})).toEqual({ availability: "live" });
    const off = parseCapabilityRead(read({ computer_use: { state: "off", reason: "client_unavailable" } }));
    expect(resolveFeature("computer-use", off ?? {})).toEqual({ availability: "gated", reason: "off" });
  });

  it("stays gated when the server does not report it, or reports it in another shape", () => {
    for (const extra of [{}, { computer_use: "on" }, { computer: { state: "on" } }, { computer_use: { state: "ON" } }]) {
      const parsed = parseCapabilityRead(read(extra)) ?? {};
      expect(resolveFeature("computer-use", parsed).availability, JSON.stringify(extra)).toBe("gated");
    }
    // Only the top-level entry counts: one inside `features` is not the server's switch.
    const inside = parseCapabilityRead({ features: { chat: { state: "on" }, computer_use: { state: "on" } } }) ?? {};
    expect(inside.computer_use).toBeUndefined();
    expect(resolveFeature("computer-use", inside).availability).toBe("gated");
    // An older server without the capability read gets the legacy chat map, which never includes it.
    expect(resolveFeature("computer-use", LEGACY_FEATURES).availability).toBe("gated");
  });
});

describe("the server capability map", () => {
  it("is signed out until a scope exists, then pending until the read answers", async () => {
    const s = source(null);
    const caps = createServerCapabilities(s.src);
    caps.sync();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "signed-out"]);
    expect(s.reads).toHaveLength(0);
    s.setScope("u1|ws1");
    caps.sync();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "pending"]);
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["live", undefined]);
    expect(caps.get("approvals")).toBe("gated");
  });

  it("turns chat off when the kill switch or flag is off", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.resolve(answer({ chat: "off" }));
    await settle();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "off"]);
  });

  it("drops the previous workspace's map at once on a switch and ignores its late answer", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    expect(caps.get("chat")).toBe("live");

    // Switch while a read for the old workspace is still out.
    caps.refresh();
    const stale = s.reads[1];
    s.setScope("u1|ws2");
    caps.sync();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "pending"]);
    expect(stale?.signal.aborted).toBe(true);
    stale?.resolve(answer({ chat: "on" }));
    await settle();
    expect(caps.reason("chat")).toBe("pending");
    s.reads[2]?.resolve(answer({ chat: "forbidden" }));
    await settle();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "forbidden"]);
  });

  it("ignores an answer whose scope changed under it, even before the map heard of the change", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.setScope("u2|ws1");
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    expect(caps.get("chat")).toBe("gated");
  });

  it("goes back to signed out on sign-out, with nothing of the previous map", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    s.setScope(null);
    caps.sync();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "signed-out"]);
  });

  it.each<[string, unknown, string]>([
    ["no answer", new NoAnswerError(), "unreachable"],
    ["a server error", webError("UNAVAILABLE", "runtime_unavailable"), "unreachable"],
    ["a non-RPC failure", new TypeError("offline"), "unreachable"],
    [
      "no workspace open yet",
      new ClientError("no-workspace", { code: "NOT_FOUND", message: "", details: { relayCode: "no_workspace" } }),
      "no-workspace",
    ],
    ["the surface switched off (web)", webError("NOT_FOUND", "client_unavailable"), "off"],
    ["the surface switched off (desktop)", hostError("NOT_IMPLEMENTED", "client_unavailable", 404), "off"],
    ["a missing scope (web)", webError("PERMISSION_DENIED", "scope_required"), "scope-required"],
    ["a missing scope (desktop)", hostError("PERMISSION_DENIED", "scope_required", 403), "scope-required"],
    ["a suspended membership", webError("TENANT_ACCESS_REVOKED", "membership_suspended"), "forbidden"],
    ["a lost membership (web)", webError("NOT_FOUND", "not_found"), "no-access"],
    ["a lost membership (desktop)", hostError("NOT_FOUND", "not_found", 404), "no-access"],
    ["an inactive workspace (web)", webError("PERMISSION_DENIED", "workspace_inactive"), "workspace-inactive"],
    ["an inactive workspace (desktop)", hostError("PERMISSION_DENIED", "workspace_inactive", 403), "workspace-inactive"],
    ["a plain 403", new RpcError({ code: "PERMISSION_DENIED", message: "" }), "forbidden"],
    ["a 401 on the read itself", new RpcError({ code: "UNAUTHENTICATED", message: "" }), "scope-required"],
    ["the surface switched off, said with a 404", webError("NOT_FOUND", "client_unavailable"), "off"],
    ["a body that broke off (desktop)", hostError("UNAVAILABLE", "unexpected_answer", 200), "unreachable"],
    ["a body that broke off (web)", new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "" }), "unreachable"],
  ])("keeps everything gated when the read fails with %s", async (_case, error, reason) => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.reject(error);
    await settle();
    for (const id of ALL_IDS) expect(caps.get(id), id).toBe("gated");
    expect(caps.reason("chat")).toBe(reason);
  });

  it.each<[string, unknown]>([
    ["a 404 page (desktop)", hostError("NOT_FOUND", "", 404)],
    ["a 404 page (web)", new RpcError({ code: "NOT_FOUND", message: "" })],
    ["a 404 page turned away by the web BFF", webError("UNAVAILABLE", "client_api_unavailable")],
    [
      "a success answer that is not JSON (web)",
      new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "", details: { relayCode: "not_json" } }),
    ],
    [
      "a success answer that is not JSON (desktop)",
      new RpcError({ code: "UNAVAILABLE", message: "", details: { relay_code: "not_json" } }),
    ],
  ])("keeps today's chat, and nothing else, on a server without the route: %s", async (_case, error) => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.reject(error);
    await settle();
    for (const id of CHAT) expect(caps.get(id), id).toBe("live");
    for (const id of ALL_IDS.filter((id) => !(CHAT as readonly string[]).includes(id))) expect(caps.get(id), id).toBe("gated");
    expect(caps.reason("room-pins")).toBe("unsupported");
    // The fallback never stands for "demo".
    expect(ALL_IDS.map((id) => caps.get(id))).not.toContain("demo");
  });

  it("follows the computer_use switch of each read, and drops it on a failed read", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.resolve({ ...answer({ chat: "on" }), computer_use: { state: "on" } });
    await settle();
    expect(caps.get("desktop-grants")).toBe("live");
    expect(caps.get("device-grants")).toBe("gated");
    caps.refresh();
    s.reads[1]?.resolve({ ...answer({ chat: "on" }), computer_use: { state: "off", reason: "client_unavailable" } });
    await settle();
    expect([caps.get("desktop-grants"), caps.reason("desktop-grants")]).toEqual(["gated", "off"]);
    caps.refresh();
    s.reads[2]?.reject(new RpcError({ code: "UNAVAILABLE", message: "" }));
    await settle();
    expect(caps.get("desktop-grants")).toBe("gated");
  });

  it("treats an answer that is not a read as a failed read", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.resolve({ chat: "on" });
    await settle();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "unreachable"]);
  });

  it("recovers from a failed read on Try again, showing the pending state meanwhile", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.reject(new NoAnswerError());
    await settle();
    caps.refresh();
    expect(caps.reason("chat")).toBe("pending");
    // A press reads the workspace again past any cache; automatic reads do not.
    expect(s.reads.map((r) => r.fresh)).toEqual([false, true]);
    s.reads[1]?.resolve(answer({ chat: "on" }));
    await settle();
    expect(caps.get("chat")).toBe("live");
  });

  it("notifies only when the map changed", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    const listener = vi.fn();
    caps.subscribe(listener);
    caps.sync();
    expect(listener).toHaveBeenCalledTimes(1);
    const before = caps.revision();
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(caps.revision()).toBe(before + 1);
    // The same answer again changes nothing; the shown map stays while it is read.
    caps.refresh();
    expect(caps.get("chat")).toBe("live");
    s.reads[1]?.resolve(answer({ chat: "on" }));
    await settle();
    expect(listener).toHaveBeenCalledTimes(2);
    // The same scope again starts no read.
    caps.sync();
    expect(s.reads).toHaveLength(2);
  });

  it("stops a read that takes too long, and shows it as failed with Try again", async () => {
    vi.useFakeTimers();
    try {
      const s = source();
      const caps = createServerCapabilities(s.src, { timeoutMs: 1_000 });
      caps.sync();
      await vi.advanceTimersByTimeAsync(999);
      expect(caps.reason("chat")).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "unreachable"]);
      expect(s.reads[0]?.signal.aborted).toBe(true);
      // Its late answer changes nothing; Try again starts a new read.
      s.reads[0]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(caps.get("chat")).toBe("gated");
      caps.refresh();
      expect(s.reads).toHaveLength(2);
      s.reads[1]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(caps.get("chat")).toBe("live");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps everything gated when the source throws before reading", async () => {
    const caps = createServerCapabilities({
      scope: () => "u1|ws1",
      read: () => {
        throw new TypeError("broken");
      },
    });
    caps.sync();
    await settle();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "unreachable"]);
  });

  it("reads nothing more once disposed", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    caps.dispose();
    expect(s.reads[0]?.signal.aborted).toBe(true);
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    expect(caps.get("chat")).toBe("gated");
    caps.refresh();
    expect(s.reads).toHaveLength(1);
  });
});

describe("a route's refusal", () => {
  function refusingTransport(error: unknown): Transport {
    return {
      kind: "web",
      request: () => Promise.reject(error),
      subscribe: () => () => {},
      onState: () => () => {},
      state: () => "connected",
      dispose: () => {},
    };
  }

  it("wins over a cached on, and has the map read again", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    expect(caps.get("chat")).toBe("live");

    const refusal = new RpcError({ code: "PERMISSION_DENIED", message: "No" });
    const transport = recheckOnRefusal(refusingTransport(refusal), caps);
    await expect(transport.request("agents.list")).rejects.toBe(refusal);
    expect(s.reads).toHaveLength(2);
    expect(s.reads[1]?.fresh).toBe(false);
    s.reads[1]?.resolve(answer({ chat: "forbidden" }));
    await settle();
    expect([caps.get("chat"), caps.reason("chat")]).toEqual(["gated", "forbidden"]);
  });

  it.each([
    webError("NOT_FOUND", "client_unavailable"),
    hostError("NOT_IMPLEMENTED", "client_unavailable", 404),
    hostError("PERMISSION_DENIED", "scope_required", 403),
    webError("TENANT_ACCESS_REVOKED", "membership_suspended"),
    // A member removed from the workspace: every route answers `not_found`.
    webError("NOT_FOUND", "not_found"),
    hostError("NOT_FOUND", "not_found", 404),
  ])("reads the map again on %o", async (error) => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    await recheckOnRefusal(refusingTransport(error), caps)
      .request("agents.list")
      .catch(() => undefined);
    expect(s.reads).toHaveLength(2);
  });

  it("does not read the map again for failures that say nothing about it, nor twice at once", async () => {
    const s = source();
    const caps = createServerCapabilities(s.src);
    caps.sync();
    s.reads[0]?.resolve(answer({ chat: "on" }));
    await settle();
    for (const error of [
      new NoAnswerError(),
      new RpcError({ code: "NOT_FOUND", message: "" }),
      new RpcError({ code: "RATE_LIMITED", message: "" }),
    ])
      await recheckOnRefusal(refusingTransport(error), caps)
        .request("agents.list")
        .catch(() => undefined);
    expect(s.reads).toHaveLength(1);
    const denied = recheckOnRefusal(refusingTransport(new RpcError({ code: "PERMISSION_DENIED", message: "" })), caps);
    await Promise.all([denied.request("agents.list").catch(() => undefined), denied.request("sessions.list").catch(() => undefined)]);
    expect(s.reads).toHaveLength(2);
    caps.dispose();
  });

  it("starts a new re-read gap on a switch, so the new workspace's first refusal reads at once", async () => {
    vi.useFakeTimers();
    try {
      const s = source();
      const caps = createServerCapabilities(s.src);
      caps.sync();
      s.reads[0]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      const refuse = () =>
        recheckOnRefusal(refusingTransport(new RpcError({ code: "PERMISSION_DENIED", message: "" })), caps)
          .request("agents.list")
          .catch(() => undefined);
      await refuse();
      expect(s.reads).toHaveLength(2);
      s.reads[1]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      s.setScope("u2|ws1");
      caps.sync();
      expect(s.reads).toHaveLength(3);
      s.reads[2]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      await refuse();
      expect(s.reads).toHaveLength(4);
      caps.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces refusals within the gap into one read, so they cannot spend the read limit", async () => {
    vi.useFakeTimers();
    try {
      const s = source();
      const caps = createServerCapabilities(s.src);
      caps.sync();
      s.reads[0]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      const denied = recheckOnRefusal(refusingTransport(new RpcError({ code: "PERMISSION_DENIED", message: "" })), caps);
      const refuse = () => denied.request("agents.list").catch(() => undefined);
      // The first refusal reads again at once.
      await refuse();
      expect(s.reads).toHaveLength(2);
      s.reads[1]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      // Refusals within the gap wait for one read at its end.
      for (let i = 0; i < 20; i += 1) await refuse();
      expect(s.reads).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(RECHECK_GAP_MS - 1);
      expect(s.reads).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(s.reads).toHaveLength(3);
      s.reads[2]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      // A queued read is dropped when the scope changes: the new scope's own read answers.
      // Several refusals queue one read, so no earlier timer outlives the switch.
      await refuse();
      await refuse();
      s.setScope("u1|ws2");
      caps.sync();
      expect(s.reads).toHaveLength(4);
      s.reads[3]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(RECHECK_GAP_MS);
      expect(s.reads).toHaveLength(4);
      // And on dispose: the gap has passed, so one refusal reads at once and the next is queued.
      await refuse();
      expect(s.reads).toHaveLength(5);
      s.reads[4]?.resolve(answer({ chat: "on" }));
      await vi.advanceTimersByTimeAsync(0);
      await refuse();
      caps.dispose();
      await vi.advanceTimersByTimeAsync(RECHECK_GAP_MS);
      expect(s.reads).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("adding a knowledge document", () => {
  it("follows the child entry whatever the group says", () => {
    for (const state of ["on", "forbidden"]) {
      const read = parseCapabilityRead({ features: { knowledge: { state, children: { document_create: { state: "on" } } } } })!;
      expect(resolveFeature("knowledge-write", read)).toEqual({ availability: "live" });
    }
    const signIn = parseCapabilityRead({
      features: { knowledge: { state: "on", children: { document_create: { state: "scope_required" } } } },
    })!;
    expect(resolveFeature("knowledge-write", signIn)).toEqual({ availability: "gated", reason: "scope-required" });
    const older = parseCapabilityRead({ features: { knowledge: { state: "on" } } })!;
    expect(resolveFeature("knowledge-write", older)).toEqual({ availability: "gated", reason: "unsupported" });
  });
});
