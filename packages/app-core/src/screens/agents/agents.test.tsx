// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { Link, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { expectSwitchedOff, type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import NewConversationScreen from "../new-conversation";
import AgentsScreen from ".";

afterEach(cleanup);

const READS = new Set(["agents.list", "agent.identity.get", "skills.list"]);
const roster = { agents: [{ id: "a1", displayName: "Alpha", status: "idle" }] };
const UNAVAILABLE_BODY =
  "This agent isn't available in your workspace right now. It may be switched off, still being set up, removed, or not shared with you.";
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

  it("reports a roster whose entries it cannot read as an error, not as no agents", async () => {
    show({ "agents.list": () => ({ agents: [{ uuid: "u1", title: "Alpha" }] }) });
    await screen.findByText("Couldn't load this");
    expect(screen.queryByText("No agents yet")).toBeNull();
  });

  it("reports an unreadable identity record as an error, not as not found", async () => {
    for (const identity of [{ agent: { id: "a1", name: "Alpha" } }, {}]) {
      show({ "agents.list": () => roster, "agent.identity.get": () => identity, "skills.list": () => [] });
      await screen.findByText("Couldn't load this");
      expect(screen.queryByText("Not found")).toBeNull();
      cleanup();
    }
  });

  it("reports skills it cannot read as a failure, and never shows a skill id as its name", async () => {
    const profile = { "agents.list": () => roster, "agent.identity.get": () => ({ id: "a1", name: "Alpha" }) };
    show({ ...profile, "skills.list": () => ({ skills: [{ foo: 1 }] }) });
    await screen.findByText("Skills couldn't load right now.");
    expect(screen.queryByText("No skills added")).toBeNull();
    cleanup();
    show({ ...profile, "skills.list": () => ({ skills: [{ id: "sk_01HX9" }] }) });
    await screen.findByText("Unnamed skill");
    expect(screen.queryByText("sk_01HX9")).toBeNull();
  });

  it("never shows a partner organisation id", async () => {
    show(
      {
        "agents.list": () => [{ id: "p", displayName: "Courier", partner: { org: "org_01HX9" } }],
        "agent.identity.get": () => ({ id: "p" }),
        "skills.list": () => [],
      },
      "/agents/p",
    );
    await screen.findByText("Partner agent");
    expect(screen.queryByText(/org_01HX9/)).toBeNull();
  });

  it("checks a fresh roster before saying an agent is unavailable, and never claims why", async () => {
    const { request } = show(
      { "agents.list": () => roster, "agent.identity.get": () => ({ agentId: "bogus" }), "skills.list": () => [] },
      "/agents/bogus",
    );
    await screen.findByText("Agent not available");
    expect(screen.getByText(UNAVAILABLE_BODY)).toBeTruthy();
    expect(screen.queryByText(/removed or you no longer have access/)).toBeNull();
    expect(screen.getAllByRole("link", { name: "All agents" })).toHaveLength(1);
    expect(screen.queryByRole("link", { name: "Message" })).toBeNull();
    expect(screen.queryByText("Unnamed agent")).toBeNull();
    expect(request.mock.calls.filter(([method]) => method === "agents.list")).toHaveLength(2);
    expect(request.mock.calls.some(([method]) => method === "agent.identity.get")).toBe(false);
  });

  it("shows the profile when a link leads to an agent missing from a stale roster but present after the refetch", async () => {
    let calls = 0;
    const later = { agents: [...roster.agents, { id: "x", displayName: "Xavier", status: "active" }] };
    const { request } = renderScreen(
      <>
        <Link to="/agents/x">open x</Link>
        <AgentsScreen />
      </>,
      {
        handlers: {
          "agents.list": () => (++calls === 1 ? roster : later),
          "agent.identity.get": (p) =>
            typeof p === "object" && p !== null && "agentId" in p && p.agentId === "x"
              ? { id: "x", name: "Xavier" }
              : { id: "a1", name: "Alpha" },
          "skills.list": () => [],
        },
        path: "/agents/a1",
        route: "/agents/:agentId?",
      },
    );
    await screen.findByRole("heading", { name: "Alpha" });
    fireEvent.click(screen.getByRole("link", { name: "open x" }));
    expect(await screen.findByRole("heading", { name: "Xavier" })).toBeTruthy();
    expect(screen.queryByText("Agent not available")).toBeNull();
    expect(request.mock.calls.filter(([method]) => method === "agents.list")).toHaveLength(2);
  });

  it("checks again when the route returns to an agent that was unavailable on an earlier visit", async () => {
    let calls = 0;
    const withY = { agents: [...roster.agents, { id: "y", displayName: "Yen", status: "active" }] };
    const { request } = renderScreen(
      <>
        <Link to="/agents/a1">open a1</Link>
        <Link to="/agents/y">open y</Link>
        <AgentsScreen />
      </>,
      {
        handlers: {
          "agents.list": () => (++calls <= 2 ? roster : withY),
          "agent.identity.get": (p) =>
            typeof p === "object" && p !== null && "agentId" in p && p.agentId === "y"
              ? { id: "y", name: "Yen" }
              : { id: "a1", name: "Alpha" },
          "skills.list": () => [],
        },
        path: "/agents/y",
        route: "/agents/:agentId?",
      },
    );
    await screen.findByText("Agent not available");
    fireEvent.click(screen.getByRole("link", { name: "open a1" }));
    await screen.findByRole("heading", { name: "Alpha" });
    fireEvent.click(screen.getByRole("link", { name: "open y" }));
    expect(await screen.findByRole("heading", { name: "Yen" })).toBeTruthy();
    expect(screen.queryByText("Agent not available")).toBeNull();
    expect(request.mock.calls.filter(([method]) => method === "agents.list")).toHaveLength(3);
  });

  it("shows the profile for a direct link once the refetched roster includes the agent", async () => {
    let calls = 0;
    show(
      {
        "agents.list": () => (++calls === 1 ? roster : { agents: [{ id: "x", displayName: "Xavier", status: "active" }] }),
        "agent.identity.get": () => ({ id: "x", name: "Xavier" }),
        "skills.list": () => [],
      },
      "/agents/x",
    );
    expect(await screen.findByRole("heading", { name: "Xavier" })).toBeTruthy();
    expect(screen.queryByText("Agent not available")).toBeNull();
  });

  it("shows the working chip only for a running agent, not for every enabled one", async () => {
    show({
      "agents.list": () => [
        { id: "a1", displayName: "Alpha", status: "active", isRunning: false },
        { id: "a2", displayName: "Beta", status: "active", isRunning: true },
      ],
      "agent.identity.get": () => ({ id: "a1", name: "Alpha" }),
      "skills.list": () => [],
    });
    const alpha = await screen.findByRole("link", { name: /Alpha/ });
    expect(alpha.textContent).toContain("idle");
    expect(alpha.textContent).not.toContain("working");
    expect(screen.getByRole("link", { name: /Beta/ }).textContent).toContain("working");
  });

  it("labels skills as the workspace's and asks for them without an agent filter", async () => {
    const { request } = show({
      "agents.list": () => roster,
      "agent.identity.get": () => ({ id: "a1", name: "Alpha" }),
      "skills.list": () => ({ skills: [{ name: "lookup" }] }),
    });
    await screen.findByText("lookup");
    expect(screen.getByText("Workspace skills")).toBeTruthy();
    expect(screen.getByText("Skills available in this workspace. Your server doesn't yet say which of them this agent uses.")).toBeTruthy();
    const skillsCall = request.mock.calls.find(([method]) => method === "skills.list");
    expect(skillsCall).toEqual(["skills.list", undefined, { signal: expect.any(AbortSignal) }]);
  });

  it("treats an agent with a top-level partner organisation as a partner, without showing the org id", async () => {
    show({ "agents.list": () => [{ id: "p", displayName: "Courier", partnerOrg: "org_1" }] });
    await screen.findByText("Only partner agents so far");
    const link = screen.getByRole("link", { name: /Courier/ });
    expect(link.getAttribute("href")).toBe("/shared");
    expect(link.textContent).toContain("PARTNER");
    expect(screen.queryByText(/org_1/)).toBeNull();
  });

  it("explains a NOT_FOUND identity read without claiming why", async () => {
    show({ "agents.list": () => roster, "agent.identity.get": rejectWith("NOT_FOUND"), "skills.list": () => [] });
    await screen.findByText("Not found");
    expect(screen.getByText(UNAVAILABLE_BODY)).toBeTruthy();
  });

  it("never shows a raw id as a name", async () => {
    show({ "agents.list": () => [{ id: "raw-id-123" }], "agent.identity.get": () => ({ id: "raw-id-123" }), "skills.list": () => [] });
    expect(await screen.findByRole("heading", { name: "Unnamed agent" })).toBeTruthy();
    expect(screen.queryByText("raw-id-123")).toBeNull();
  });

  it("shows what the roster says when the server has no profile read, with a way to write to the agent", async () => {
    const element = (
      <Routes>
        <Route path="/agents/:agentId?" element={<AgentsScreen />} />
        <Route path="/chat/new" element={<NewConversationScreen />} />
      </Routes>
    );
    const agents = [
      { id: "a1", displayName: "Alpha", name: "Alpha" },
      { id: "a2", displayName: "Beta", name: "Beta" },
    ];
    renderScreen(element, {
      handlers: { "agents.list": () => ({ agents }), "agent.identity.get": rejectWith("METHOD_NOT_FOUND") },
      path: "/agents/a2",
      capabilities: { chat: "live", agents: "live" },
    });
    await screen.findByRole("heading", { name: "Beta" });
    screen.getByText(/doesn't report this agent's details yet/);
    expect(screen.queryByText("Not available on this server")).toBeNull();
    expect(screen.queryByText("Workspace skills")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Message" }));
    expect((await screen.findByLabelText<HTMLSelectElement>("Agent")).value).toBe("a2");
  });

  it("uses the roster name when the identity has none", async () => {
    show({ "agents.list": () => roster, "agent.identity.get": () => ({ id: "a1" }), "skills.list": () => [] });
    expect(await screen.findByRole("heading", { name: "Alpha" })).toBeTruthy();
  });

  it("points a partner-only roster to the shared rooms instead of claiming there are no agents", async () => {
    show({ "agents.list": () => [{ id: "p", displayName: "Dispatch", partner: { name: "Partner Co" } }] });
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
    // An unflagged INTERNAL is retried once first, so allow for the backoff.
    await screen.findByText("Skills couldn't load right now.", undefined, { timeout: 4000 });
  });
});
