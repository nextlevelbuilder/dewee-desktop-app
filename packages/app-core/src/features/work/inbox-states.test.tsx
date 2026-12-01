// @vitest-environment jsdom
import { RpcError } from "@dewee/core";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import InboxScreen from "../../screens/inbox";
import { scopeOf } from "../conversation/scope";
import { reviewLinkState } from "./return-path";
import { expectBlocked, renderScreen, WORK_TEST_USER, WORK_TEST_WORKSPACE } from "./test-utils";

const NO_TASKS = () => ({ tasks: [], count: 0 });
const NO_APPROVALS = () => ({ pending: [] });

afterEach(cleanup);

describe("inbox never shows a false empty state", () => {
  it("reports a task load failure instead of 'nothing needs you'", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": () => {
          throw new RpcError({ code: "UNAVAILABLE", message: "down", retryable: true });
        },
      },
    });
    expect(await screen.findByText("Couldn't load this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("What needs you.");
    expect(screen.getByRole("tab", { name: "Needs me" })).toBeTruthy();
  });

  it("says a malformed reply can't be read, without a retry that cannot help", async () => {
    renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": () => ({}) } });
    expect(await screen.findByText("This reply couldn't be read", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open Chat" })).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("explains missing access without offering a retry", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      handlers: {
        "native_task.list": NO_TASKS,
        "exec.approval.list": () => {
          throw new RpcError({ code: "UNAUTHORIZED", message: "no" });
        },
      },
    });
    expect(await screen.findByText("You don't have access to this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows the empty state only when every enabled source answered", async () => {
    renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS } });
    expect(await screen.findByText("Nothing needs you")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Needs me 0" })).toBeTruthy();
  });

  it("says nothing can show when both approvals and tasks are off", () => {
    renderScreen(InboxScreen, { path: "/inbox", capabilities: {} });
    expect(screen.getByText("Nothing can show here yet")).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("explains a review link this session opened to a request that is no longer waiting", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox?review=gone",
      state: reviewLinkState(scopeOf({ user: WORK_TEST_USER, workspace: WORK_TEST_WORKSPACE })),
      handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS },
    });
    expect(await screen.findByRole("dialog", { name: "This request is no longer waiting" })).toBeTruthy();
  });

  it("says nothing about a request named only by an unstamped link", async () => {
    const { router } = renderScreen(InboxScreen, {
      path: "/inbox?review=gone",
      handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS },
    });
    await waitFor(() => expect(router.state.location.search).toBe(""));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps notification settings read-only but reachable outside demo", async () => {
    renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS } });
    const box = screen.getByRole("checkbox", { name: "Agent progress steps" }) as HTMLInputElement;
    expectBlocked(box, /doesn't sync notification settings/);
    expect(box.checked).toBe(false);
  });
});
