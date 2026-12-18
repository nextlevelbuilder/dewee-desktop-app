// @vitest-environment jsdom
import {
  type Availability,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  memoryStorage,
} from "@dewee/core";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

/**
 * Screens load lazily and answer through fixture requests, so on a busy machine they can
 * take far longer than the default one second wait. Waits still return as soon as the
 * state holds; the ceiling only bounds a screen that never arrives.
 */
const SETTLE = { timeout: 15_000 };
const TEST_TIMEOUT = 60_000;

function renderAt(path: string, pattern: string, Screen: ComponentType, demo: boolean, workbench: Availability = "dark") {
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport: createFixtureTransport(demo ? demoHandlers : {}),
    capabilities: createCapabilities(
      demo
        ? { ...DEMO_CAPABILITIES, workbench }
        : { tasks: "live", "team-tasks": "live", "task-stop": "live", approvals: "live", inbox: "live" },
    ),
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
  it(
    "inbox shows the sample approval and four things needing you",
    async () => {
      renderAt("/inbox", "/inbox", InboxScreen, true);
      expect(await screen.findByText("Send restock quote to Sách Bình Minh", undefined, SETTLE)).toBeTruthy();
      // Sample-only inbox items arrive with the lazily loaded sample module.
      expect(await screen.findByRole("heading", { level: 1, name: /4 things/ }, SETTLE)).toBeTruthy();
      expect((await screen.findAllByText("DEMO DATA", undefined, SETTLE)).length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT,
  );

  it(
    "tasks board groups sample work into columns",
    async () => {
      renderAt("/tasks", "/tasks", TasksScreen, true);
      expect(await screen.findByText("Restock quote · 500 copies", undefined, SETTLE)).toBeTruthy();
      expect(await screen.findByText("Weekly bestseller report", undefined, SETTLE)).toBeTruthy();
      expect(await screen.findByRole("heading", { name: "Ready for review" }, SETTLE)).toBeTruthy();
    },
    TEST_TIMEOUT,
  );

  it(
    "inbox filter tabs name the panel they fill, and the panel takes its name from the selected tab",
    async () => {
      renderAt("/inbox", "/inbox", InboxScreen, true);
      const list = await screen.findByRole("tablist", { name: "Inbox filter" }, SETTLE);
      const panel = screen.getByRole("tabpanel");
      const tabs = within(list).getAllByRole("tab");
      expect(tabs).toHaveLength(3);
      for (const tab of tabs) {
        expect(tab.id).not.toBe("");
        expect(tab.getAttribute("aria-controls")).toBe(panel.id);
      }
      expect(panel.id).not.toBe("");
      expect(new Set(tabs.map((t) => t.id)).size).toBe(3);
      const selected = () => tabs.find((t) => t.getAttribute("aria-selected") === "true");
      expect(panel.getAttribute("aria-labelledby")).toBe(selected()?.id);
      expect(screen.getByRole("tabpanel", { name: selected()?.textContent ?? "" })).toBe(panel);
      fireEvent.click(within(list).getByRole("tab", { name: /^Done/ }));
      const done = within(list).getByRole("tab", { name: /^Done/ });
      expect(done.getAttribute("aria-selected")).toBe("true");
      expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(done.id);
    },
    TEST_TIMEOUT,
  );

  it(
    "tasks scope and view are pressed-or-not toggle buttons, each its own tab stop",
    async () => {
      renderAt("/tasks", "/tasks", TasksScreen, true);
      await screen.findByText("Restock quote · 500 copies", undefined, SETTLE);
      const pressed = (group: HTMLElement) =>
        within(group)
          .getAllByRole("button")
          .map((b) => [b.textContent, b.getAttribute("aria-pressed"), b.tabIndex]);
      const scope = screen.getByRole("group", { name: "Whose work" });
      const view = screen.getByRole("group", { name: "View" });
      expect(pressed(scope)).toEqual([
        ["Mine", "false", 0],
        ["All rooms", "true", 0],
      ]);
      expect(pressed(view)).toEqual([
        ["Board", "true", 0],
        ["List", "false", 0],
      ]);
      expect(screen.queryAllByRole("tab")).toHaveLength(0);
      expect(screen.queryAllByRole("radio")).toHaveLength(0);
      fireEvent.click(within(view).getByRole("button", { name: "List" }));
      expect(pressed(view)).toEqual([
        ["Board", "false", 0],
        ["List", "true", 0],
      ]);
      fireEvent.click(within(scope).getByRole("button", { name: "Mine" }));
      expect(pressed(scope)).toEqual([
        ["Mine", "true", 0],
        ["All rooms", "false", 0],
      ]);
    },
    TEST_TIMEOUT,
  );

  it(
    "task run view shows the MCP form, dark app frame and timeline",
    async () => {
      renderAt("/tasks/demo-t142", "/tasks/:taskId", McpTaskScreen, true);
      expect(await screen.findByRole("heading", { name: "Restock quote · 500 copies" }, SETTLE)).toBeTruthy();
      expect(await screen.findByText("Not a Dewee approval", undefined, SETTLE)).toBeTruthy();
      expect(await screen.findByText("MCP Apps are off in this build", undefined, SETTLE)).toBeTruthy();
      expect(await screen.findByText("Read stock", undefined, SETTLE)).toBeTruthy();
    },
    TEST_TIMEOUT,
  );

  it(
    "review stays read-only while the workbench is dark",
    async () => {
      renderAt("/review", "/review/:runId?", DiffReviewScreen, true);
      expect(await screen.findByText("Off in this build", undefined, SETTLE)).toBeTruthy();
      expectBlocked(await screen.findByRole("button", { name: "Accept result" }, SETTLE), /DevBox review is switched off/);
      expectBlocked(await screen.findByRole("button", { name: "Request changes" }, SETTLE), /DevBox review is switched off/);
      const note = (await screen.findByLabelText("Note to agent (optional)", undefined, SETTLE)) as HTMLTextAreaElement;
      expect(note.readOnly).toBe(true);
      expect(note.disabled).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    "audit log lists sample records with export gated",
    async () => {
      renderAt("/audit", "/audit", AuditScreen, true);
      expect((await screen.findAllByRole("row", undefined, SETTLE)).length).toBeGreaterThan(1);
      expectBlocked(await screen.findByRole("button", { name: "Export CSV" }, SETTLE), /./);
      expect((await screen.findAllByRole("button", { name: "Copy Trace" }, SETTLE)).length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT,
  );
});

describe("without a demo runtime nothing is simulated", () => {
  it("audit explains it is unavailable", () => {
    renderAt("/audit", "/audit", AuditScreen, false);
    expect(screen.getByText("Audit log isn't available in this client yet")).toBeTruthy();
    expect(screen.queryAllByRole("row")).toHaveLength(0);
  });

  it(
    "inbox shows no sample cards and reports the load failure",
    async () => {
      renderAt("/inbox", "/inbox", InboxScreen, false);
      expect(await screen.findAllByText("Couldn't load this", undefined, SETTLE)).toBeTruthy();
      expect(screen.queryByText("Which warehouse ships the Tết combo?")).toBeNull();
    },
    TEST_TIMEOUT,
  );
});
