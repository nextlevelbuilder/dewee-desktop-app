// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { type FollowedRun, firstRun, noteFirstRun, questionAnswered, seeFirstRun, unseenFirstRun } from "./followed-run";
import { announceSignOut, verifiedKey } from "./verified-key";

const OTHER = { ...TEST_ACCOUNT, id: "someone-else" };
const key = verifiedKey(TEST_ACCOUNT, "c");

describe("the runs noted for a conversation's first message", () => {
  afterEach(() => announceSignOut(TEST_ACCOUNT));

  it("are the newest twenty, the oldest going first", () => {
    for (let n = 1; n <= 21; n += 1) noteFirstRun(`r${n}`, key);
    expect(firstRun("r1")).toBeUndefined();
    expect(firstRun("r2")).toEqual({ runId: "r2", after: null, by: "message" });
    expect(firstRun("r21")).toBeDefined();
  });

  it("keep what started a run after it was seen, but not that it is still to be told", () => {
    noteFirstRun("r1", key);
    expect(unseenFirstRun("r1")).toEqual(firstRun("r1"));
    seeFirstRun("r1");
    expect(unseenFirstRun("r1")).toBeUndefined();
    expect(firstRun("r1")).toBeDefined();
    expect(unseenFirstRun("unknown")).toBeUndefined();
    seeFirstRun("unknown");
    expect(firstRun("unknown")).toBeUndefined();
  });

  it("go with the account that signs out, and those of no verified identity with any", async () => {
    noteFirstRun("mine", key);
    noteFirstRun("unverified", null);
    await announceSignOut(OTHER);
    expect(firstRun("mine")).toBeDefined();
    expect(firstRun("unverified")).toBeUndefined();
    await announceSignOut(TEST_ACCOUNT);
    expect(firstRun("mine")).toBeUndefined();
  });
});

describe("a question surely answered in history", () => {
  const history = [
    { id: "1", author: { kind: "me" as const, name: "" }, text: "a  question" },
    { id: "2", author: { kind: "agent" as const, name: "" }, text: "its reply" },
  ];
  const run: FollowedRun = { runId: "r1", after: null, by: "message" };

  it("is the message that started the run, whatever its spaces", () => {
    expect(questionAnswered(history, run, "a question")).toBe(true);
  });

  it.each([
    ["its words are not known here", run, undefined],
    ["a card's answer started the run", { ...run, by: "card" }, "a question"],
    ["it was placed by another message", { ...run, by: "other" }, "a question"],
    ["only the server told of the run", { ...run, by: undefined }, "a question"],
    ["where its turn begins is not known", { ...run, after: undefined }, "a question"],
    ["the row before its turn is not there", { ...run, after: "gone" }, "a question"],
  ] as [string, FollowedRun, string | undefined][])("is none when %s", (_why, followed, words) => {
    expect(questionAnswered(history, followed, words)).toBe(false);
  });
});
