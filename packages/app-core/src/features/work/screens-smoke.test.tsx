// @vitest-environment jsdom
import {
  type Availability,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  memoryStorage,
} from "@dewee/core";
import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import AuditScreen from "../../screens/audit";
import DiffReviewScreen from "../../screens/diff-review";
import InboxScreen from "../../screens/inbox";
import McpTaskScreen from "../../screens/mcp-task";
import TasksScreen from "../../screens/tasks";
import { useSession } from "../../shell/session";
import { demoHandlers } from "./demo";
import { expectBlocked, WORK_TEST_USER, WORK_TEST_WORKSPACE } from "./test-utils";

function renderAt(path: string, pattern: string, Screen: ComponentType, demo: boolean, workbench: Availability = "dark") {
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport: createFixtureTransport(demo ? demoHandlers : {}),
    capabilities: createCapabilities(demo ? { ...DEMO_CAPABILITIES, workbench } : { tasks: "live", approvals: "live", inbox: "live" }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const router = createMemoryRouter([{ path: pattern, element: <Screen /> }], { initialEntries: [path] });
  // Work data is read only for a signed-in session, as the demo runtime and sign-in provide.
  if (!useSession.getState().user) useSession.getState().setSession(WORK_TEST_USER, WORK_TEST_WORKSPACE);
  return render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}

afterEach(cleanup);

describe("demo screens render", () => {
  it("inbox shows the sample approval and four things needing you", async () => {
    renderAt("/inbox", "/inbox", InboxScreen, true);
    expect(await screen.findByText("Send restock quote to Sách Bình Minh")).toBeTruthy();
    // Sample-only inbox items arrive with the lazily loaded sample module.
    expect(await screen.findByRole("heading", { level: 1, name: /4 things/ })).toBeTruthy();
    expect(screen.getAllByText("DEMO DATA").length).toBeGreaterThan(0);
  });

  it("tasks board groups sample work into columns", async () => {
    renderAt("/tasks", "/tasks", TasksScreen, true);
    expect(await screen.findByText("Restock quote · 500 copies")).toBeTruthy();
    expect(await screen.findByText("Weekly bestseller report")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Ready for review" })).toBeTruthy();
  });

  it("task run view shows the MCP form, dark app frame and timeline", async () => {
    renderAt("/tasks/demo-t142", "/tasks/:taskId", McpTaskScreen, true);
    expect(await screen.findByRole("heading", { name: "Restock quote · 500 copies" })).toBeTruthy();
    expect(screen.getByText("Not a Dewee approval")).toBeTruthy();
    expect(screen.getByText("MCP Apps are off in this build")).toBeTruthy();
    expect(await screen.findByText("Read stock")).toBeTruthy();
  });

  it("review stays read-only while the workbench is dark", async () => {
    renderAt("/review", "/review/:runId?", DiffReviewScreen, true);
    expect(await screen.findByText("Off in this build")).toBeTruthy();
    expectBlocked(screen.getByRole("button", { name: "Accept result" }), /DevBox review is switched off/);
    expectBlocked(screen.getByRole("button", { name: "Request changes" }), /DevBox review is switched off/);
    const note = screen.getByLabelText("Note to agent (optional)") as HTMLTextAreaElement;
    expect(note.readOnly).toBe(true);
    expect(note.disabled).toBe(false);
  });

  it("audit log lists sample records with export gated", async () => {
    renderAt("/audit", "/audit", AuditScreen, true);
    expect((await screen.findAllByRole("row")).length).toBeGreaterThan(1);
    expectBlocked(screen.getByRole("button", { name: "Export CSV" }), /./);
    expect(screen.getAllByRole("button", { name: "Copy Trace" }).length).toBeGreaterThan(0);
  });
});

describe("without a demo runtime nothing is simulated", () => {
  it("audit explains it is unavailable", () => {
    renderAt("/audit", "/audit", AuditScreen, false);
    expect(screen.getByText("Audit log isn't available in this client yet")).toBeTruthy();
    expect(screen.queryAllByRole("row")).toHaveLength(0);
  });

  it("inbox shows no sample cards and reports the load failure", async () => {
    renderAt("/inbox", "/inbox", InboxScreen, false);
    expect(await screen.findAllByText("Couldn't load this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText("Which warehouse ships the Tết combo?")).toBeNull();
  });
});
