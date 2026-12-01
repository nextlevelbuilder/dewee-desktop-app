// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectSwitchedOff, type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import AgentsScreen from ".";

afterEach(cleanup);

const READS = new Set(["agents.list", "agent.identity.get", "skills.list"]);
const roster = { agents: [{ id: "a1", displayName: "Alpha", status: "idle" }] };
const show = (handlers: Handlers, path = "/agents") => renderScreen(<AgentsScreen />, { handlers, path, route: "/agents/:agentId?" });

describe("Agents screen outside demo builds", () => {
  it("asks a signed-out user to sign in, with a single action and no sample data", async () => {
    show({ "agents.list": rejectWith("UNAUTHENTICATED") });
    await screen.findByText("Sign in to see this");
    expect(screen.getAllByRole("link", { name: "Sign in" })).toHaveLength(1);
    expect(screen.queryByText("No agents yet")).toBeNull();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
  });

  it("explains a method the server does not offer", async () => {
    show({ "agents.list": rejectWith("METHOD_NOT_FOUND") });
    await screen.findByText("Not available on this server");
    expect(screen.getAllByRole("link", { name: "Back to Home" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows access denied without a pointless retry", async () => {
    show({ "agents.list": rejectWith("PERMISSION_DENIED") });
    await screen.findByText("You don't have access to this");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("offers retry for a retryable failure and asks again when used", async () => {
    const { request } = show({ "agents.list": rejectWith("UNAVAILABLE", true) });
    const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 });
    const before = request.mock.calls.length;
    fireEvent.click(retry);
    expect(request.mock.calls.length).toBeGreaterThan(before);
  });

  it("reports an unreadable roster as an error, never as an empty workspace", async () => {
    show({ "agents.list": () => ({ agents: "x" }) });
    await screen.findByText("Couldn't load this");
    expect(screen.queryByText("No agents yet")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("explains a profile that no longer exists", async () => {
    show({ "agents.list": () => roster, "agent.identity.get": rejectWith("NOT_FOUND"), "skills.list": () => [] });
    await screen.findByText("Not found");
    expect(screen.getByText("This agent was removed or you no longer have access to it.")).toBeTruthy();
  });

  it("never shows a raw id as a name", async () => {
    show({ "agents.list": () => [{ id: "raw-id-123" }], "agent.identity.get": () => ({ id: "raw-id-123" }), "skills.list": () => [] });
    expect(await screen.findByRole("heading", { name: "Unnamed agent" })).toBeTruthy();
    expect(screen.queryByText("raw-id-123")).toBeNull();
  });

  it("uses the roster name when the identity has none", async () => {
    show({ "agents.list": () => roster, "agent.identity.get": () => ({ id: "a1" }), "skills.list": () => [] });
    expect(await screen.findByRole("heading", { name: "Alpha" })).toBeTruthy();
  });

  it("points a partner-only roster to the shared rooms instead of claiming there are no agents", async () => {
    show({ "agents.list": () => [{ id: "p", displayName: "Dispatch", partner: { org: "Partner Co" } }] });
    await screen.findByText("Only partner agents so far");
    expect(screen.queryByText("No agents yet")).toBeNull();
  });

  it("labels disabled skills, surfaces a skills failure and keeps policy actions switched off", async () => {
    const skills = { skills: [{ name: "lookup" }, { name: "deploy", enabled: false }] };
    const { request } = show(
      { "agents.list": () => roster, "agent.identity.get": () => ({ id: "a1", name: "Alpha" }), "skills.list": () => skills },
      "/agents/a1",
    );
    await screen.findByText("deploy · off");
    expect(screen.getByText("lookup")).toBeTruthy();
    for (const name of ["Give a task", "Change permissions", "New agent"]) {
      expectSwitchedOff(screen.getByRole("button", { name }), request);
    }
    expect(request.mock.calls.every(([method]) => READS.has(method))).toBe(true);
    cleanup();
    show({ "agents.list": () => roster, "agent.identity.get": () => ({ id: "a1", name: "Alpha" }), "skills.list": rejectWith("INTERNAL") });
    await screen.findByText("Skills couldn't load right now.");
  });
});
