import { describe, expect, it } from "vitest";
import { devboxIdOf } from "./client-relay";
import { DEVBOX_TASKS_MAX, DEVBOXES_MAX, isDevboxId, parseDevboxList, parseDevboxTasks, serverKnowsDevboxScope } from "./devbox-routes";

const ID = "00000000-0000-4000-8000-0000000000b1";
const box = { id: ID, name: "build", state: "sleeping", preset: "small" };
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

describe("the DevBox list", () => {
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
