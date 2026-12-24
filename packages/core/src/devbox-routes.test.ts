import { describe, expect, it } from "vitest";
import { DEMO_CAPABILITIES } from "./capabilities";
import { devboxActionOf, devboxIdOf } from "./client-relay";
import {
  DEVBOX_ACTION_TIMEOUT_MS,
  DEVBOX_TASKS_MAX,
  DEVBOXES_MAX,
  devboxActionBody,
  isDevboxAction,
  isDevboxId,
  parseDevboxActionResult,
  parseDevboxList,
  parseDevboxTasks,
  serverKnowsDevboxControlScope,
  serverKnowsDevboxScope,
} from "./devbox-routes";
import { SERVER_ENTRIES } from "./server-capabilities";

const ID = "00000000-0000-4000-8000-0000000000b1";
const box = { id: ID, name: "build", state: "sleeping", preset: "small" };
const REVISION = "5f2b8c0d9e1a4b7c8d6e5f4a3b2c1d0e";
const task = {
  id: "00000000-0000-4000-8000-0000000000c1",
  runtime: "claude",
  state: "succeeded",
  created_at: "2026-12-23T01:00:00Z",
  started_at: "2026-12-23T01:00:05Z",
  finished_at: "2026-12-23T01:04:00Z",
};

describe("the devbox sign-in scope", () => {
  it("is known only to a server whose check says exactly true", () => {
    expect(serverKnowsDevboxScope({ supports: { devbox: true } })).toBe(true);
    for (const meta of [
      undefined,
      null,
      "devbox",
      {},
      { devbox: true },
      { supports: null },
      { supports: ["devbox"] },
      { supports: {} },
      { supports: { workspace_search: true } },
      { supports: { devbox: false } },
      { supports: { devbox: "true" } },
      { supports: { devbox: 1 } },
    ])
      expect(serverKnowsDevboxScope(meta), JSON.stringify(meta)).toBe(false);
  });
});

describe("the devbox_control sign-in scope", () => {
  it("is known only to a server whose check says exactly true for the reads and the actions", () => {
    expect(serverKnowsDevboxControlScope({ supports: { devbox: true, devbox_control: true } })).toBe(true);
    for (const supports of [
      undefined,
      null,
      {},
      { devbox: true },
      { devbox_control: true },
      { devbox: false, devbox_control: true },
      { devbox: true, devbox_control: false },
      { devbox: true, devbox_control: "true" },
      { devbox: true, devbox_control: 1 },
    ])
      expect(serverKnowsDevboxControlScope({ supports }), JSON.stringify(supports)).toBe(false);
  });

  it("is a feature of its own that needs the reads too and is never on in a demo map", () => {
    expect(SERVER_ENTRIES["devbox-control"]).toEqual(["devbox", "devbox_control"]);
    expect(DEMO_CAPABILITIES["devbox-control"]).toBe("dark");
  });
});

describe("the DevBox list", () => {
  it("reads the revision and the person's right to control a box when the server gives them", () => {
    const row = { ...box, revision: REVISION, can_control: true };
    expect(parseDevboxList({ devboxes: [row, box], truncated: false })?.devboxes).toEqual([
      { ...box, revision: REVISION, canControl: true },
      box,
    ]);
  });

  it("reads the served rows and ignores fields added later", () => {
    expect(parseDevboxList({ devboxes: [{ ...box, region: "sg" }], truncated: false, next: 1 })).toEqual({
      devboxes: [box],
      truncated: false,
    });
    expect(parseDevboxList({ devboxes: [], truncated: false })).toEqual({ devboxes: [], truncated: false });
  });

  it("keeps a state and a size it does not know", () => {
    const later = { ...box, state: "migrating", preset: "gpu-2x" };
    expect(parseDevboxList({ devboxes: [later], truncated: true })).toEqual({ devboxes: [later], truncated: true });
  });

  it.each([
    ["no answer", null],
    ["a bare list", [box]],
    ["no word on whether it is complete", { devboxes: [] }],
    ["a truncated flag that is not a boolean", { devboxes: [], truncated: "false" }],
    ["no list", { truncated: false }],
    ["a row that is not an object", { devboxes: ["build"], truncated: false }],
    ["an id that is not a UUID", { devboxes: [{ ...box, id: "../x" }], truncated: false }],
    ["a missing name", { devboxes: [{ ...box, name: undefined }], truncated: false }],
    ["a free-text state", { devboxes: [{ ...box, state: "Going to sleep" }], truncated: false }],
    ["a missing size", { devboxes: [{ ...box, preset: null }], truncated: false }],
    ["one bad row among good ones", { devboxes: [box, { ...box, state: "" }], truncated: false }],
    ["a revision that is not one", { devboxes: [{ ...box, revision: "a b" }], truncated: false }],
    ["an empty revision", { devboxes: [{ ...box, revision: "" }], truncated: false }],
    ["a right to control that is not a boolean", { devboxes: [{ ...box, can_control: "true" }], truncated: false }],
    ["more rows than the contract allows", { devboxes: Array(DEVBOXES_MAX + 1).fill(box), truncated: true }],
  ])("refuses %s", (_label, raw) => {
    expect(parseDevboxList(raw)).toBeUndefined();
  });
});

describe("a DevBox's tasks", () => {
  it("reads a queued and a finished task, and keeps values it does not know", () => {
    const queued = { ...task, runtime: "dsh", state: "waiting_input", started_at: null, finished_at: null, prompt: "never read" };
    expect(parseDevboxTasks({ tasks: [queued, task] })).toEqual([
      {
        id: task.id,
        runtime: "dsh",
        state: "waiting_input",
        createdAt: new Date("2026-12-23T01:00:00Z"),
        startedAt: null,
        finishedAt: null,
      },
      {
        id: task.id,
        runtime: "claude",
        state: "succeeded",
        createdAt: new Date("2026-12-23T01:00:00Z"),
        startedAt: new Date("2026-12-23T01:00:05Z"),
        finishedAt: new Date("2026-12-23T01:04:00Z"),
      },
    ]);
  });

  it.each([
    ["no list", {}],
    ["a free-text state", { tasks: [{ ...task, state: "Fix the login page" }] }],
    ["a free-text runtime", { tasks: [{ ...task, runtime: "Claude Code" }] }],
    ["no id", { tasks: [{ ...task, id: "" }] }],
    ["no creation time", { tasks: [{ ...task, created_at: null }] }],
    ["a time that is not one", { tasks: [{ ...task, finished_at: "yesterday" }] }],
    ["a date with no time", { tasks: [{ ...task, created_at: "2026-12-23" }] }],
    ["a start that was left out", { tasks: [{ ...task, started_at: undefined }] }],
    ["more rows than the contract allows", { tasks: Array(DEVBOX_TASKS_MAX + 1).fill(task) }],
  ])("refuses %s", (_label, raw) => {
    expect(parseDevboxTasks(raw)).toBeUndefined();
  });
});

describe("a DevBox id", () => {
  it("is a UUID, never trimmed, checked before any request", () => {
    expect(isDevboxId(ID.toUpperCase())).toBe(true);
    expect(devboxIdOf({ devboxId: ID })).toBe(ID);
    for (const devboxId of [undefined, "", "build", ` ${ID}`, `${ID}/tasks`, "../x"])
      expect(() => devboxIdOf({ devboxId }), String(devboxId)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });
});

describe("a DevBox action", () => {
  it("is one of three", () => {
    expect(["wake", "sleep", "stop"].every(isDevboxAction)).toBe(true);
    for (const v of ["restart", "delete", "Wake", "", undefined, null, 1]) expect(isDevboxAction(v), String(v)).toBe(false);
  });

  it("names the box's revision, and interrupts tasks only when the caller says exactly true", () => {
    expect(devboxActionOf("wake", { devboxId: ID, revision: REVISION })).toEqual({ devboxId: ID, body: { revision: REVISION } });
    expect(devboxActionOf("sleep", { devboxId: ID, revision: REVISION }).body).toEqual({ revision: REVISION });
    expect(devboxActionOf("stop", { devboxId: ID, revision: REVISION, interruptTasks: true }).body).toEqual({
      revision: REVISION,
      interrupt_tasks: true,
    });
  });

  it.each([
    ["no box", "sleep", { revision: REVISION }],
    ["a box that is not a UUID", "sleep", { devboxId: "../x", revision: REVISION }],
    ["no revision", "sleep", { devboxId: ID }],
    ["a revision with a space", "sleep", { devboxId: ID, revision: ` ${REVISION}` }],
    ["a revision that is too long", "sleep", { devboxId: ID, revision: "a".repeat(129) }],
    ["interruptTasks that is false", "stop", { devboxId: ID, revision: REVISION, interruptTasks: false }],
    ["interruptTasks that is a string", "stop", { devboxId: ID, revision: REVISION, interruptTasks: "true" }],
    ["a wake that interrupts tasks", "wake", { devboxId: ID, revision: REVISION, interruptTasks: true }],
  ] as const)("is refused before any request with %s", (_label, action, raw) => {
    expect(() => devboxActionOf(action, raw)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("has a body of two known fields and nothing else", () => {
    expect(devboxActionBody("stop", { revision: REVISION, interrupt_tasks: true })).toEqual({ revision: REVISION, interrupt_tasks: true });
    for (const raw of [null, [], "x", {}, { revision: REVISION, force: true }, { revision: 1 }])
      expect(devboxActionBody("stop", raw), JSON.stringify(raw)).toBeUndefined();
  });

  it("is waited for longer than the server's own 90 seconds", () => {
    expect(DEVBOX_ACTION_TIMEOUT_MS).toBeGreaterThan(90_000);
  });
});

describe("a DevBox action's answer", () => {
  const answered = { ...box, state: "ready", revision: "r2", can_control: true };

  it("is the box as it now is, and whether finished work waits for its checks", () => {
    const devbox = { ...box, state: "ready", revision: "r2", canControl: true };
    expect(parseDevboxActionResult({ devbox: answered }, ID)).toEqual({ devbox, checksWaiting: false });
    expect(parseDevboxActionResult({ devbox: answered, checks_waiting: false }, ID)?.checksWaiting).toBe(false);
    expect(parseDevboxActionResult({ devbox: answered, checks_waiting: true, later: 1 }, ID.toUpperCase())).toEqual({
      devbox,
      checksWaiting: true,
    });
  });

  it.each([
    ["no answer", null],
    ["no box", { checks_waiting: true }],
    ["a box that breaks the contract", { devbox: { ...answered, state: "Waking up" } }],
    ["another box", { devbox: { ...answered, id: "00000000-0000-4000-8000-0000000000b2" } }],
    ["checks_waiting that is not a boolean", { devbox: answered, checks_waiting: "true" }],
  ])("is refused with %s", (_label, raw) => {
    expect(parseDevboxActionResult(raw, ID)).toBeUndefined();
  });
});
