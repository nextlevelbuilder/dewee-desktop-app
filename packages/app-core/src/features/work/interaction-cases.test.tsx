// @vitest-environment jsdom
import { DECISION_KEY, RpcError } from "@dewee/core";
import { Dialog } from "@dewee/ui";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import InboxScreen from "../../screens/inbox";
import { caseMessages } from "../../screens/inbox/case-messages";
import { readMessages } from "../../shared/messages";
import { scopeOf } from "../conversation/scope";
import { caseOutcome, parseCase } from "./interactions";
import { workMessages } from "./messages";
import { reviewLinkState } from "./return-path";
import { expectBlocked, renderScreen, WORK_TEST_USER, WORK_TEST_WORKSPACE } from "./test-utils";

const CASE_A = "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const CASE_Q = "7e2b4c6d-8f0a-4b1c-9d2e-3f4a5b6c7d8e";
const NO_APPROVALS = () => ({ pending: [] });
const NO_TASKS = () => ({ tasks: [], count: 0 });
const LIVE = { tasks: "live", approvals: "live", inbox: "live" } as const;

/** A case as every host hands it to the screens (`mapInteractionCase` in `@dewee/core`). */
const kase = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  code: "IC-1",
  kind: "approval",
  state: "pending",
  agentName: "Billing agent",
  actionKind: "invoice.send",
  actionHash: "ah-1",
  actionSummary: "Send the March invoice to Acme",
  actionFacts: [{ label: "Recipient", value: "billing@acme.example", withheld: false }],
  risk: "medium",
  deadline: Date.now() + 3_600_000,
  decision: "",
  decidedBy: "",
  decidedAt: 0,
  canDecide: true,
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now() - 60_000,
  response: "",
  closedReason: "",
  ...over,
});
const question = (over: Record<string, unknown> = {}) =>
  kase(CASE_Q, { kind: "consultation", actionSummary: "Which address should the invoice use?", actionFacts: [], ...over });

const handlers = (extra: Record<string, unknown> = {}) => ({
  "exec.approval.list": NO_APPROVALS,
  "native_task.list": NO_TASKS,
  "interaction.list": () => ({ cases: [kase(CASE_A), question()], more: false }),
  "interaction.get": (p: unknown) => ({ case: (p as { caseId: string }).caseId === CASE_Q ? question() : kase(CASE_A) }),
  ...extra,
});

afterEach(cleanup);

async function openCase(summary: string) {
  fireEvent.click(await screen.findByRole("button", { name: `Open: ${summary}` }));
  return screen.findByRole("dialog");
}

describe("Inbox: what agents asked", () => {
  it("lists the server's open cases under Needs me and counts them", async () => {
    renderScreen(InboxScreen, { path: "/inbox", capabilities: LIVE, handlers: handlers() });
    expect(await screen.findByText("Send the March invoice to Acme")).toBeTruthy();
    expect(screen.getByText("Which address should the invoice use?")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Asked by agents" })).toBeTruthy();
    expect(screen.getByText("APPROVAL")).toBeTruthy();
    expect(screen.getByText("QUESTION")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Needs me 2" })).toBeTruthy();
  });

  it("says no agent is waiting only once the server answered with none", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({ "interaction.list": () => ({ cases: [], more: false }) }),
    });
    expect(await screen.findByText("No agent is waiting on you right now.")).toBeTruthy();
    expect(await screen.findByText("Nothing needs you")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Needs me 0" })).toBeTruthy();
  });

  it("shows a loading state, and no count, while the cases are read", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({ "interaction.list": () => new Promise(() => {}) }),
    });
    expect(await screen.findByRole("status", { name: "Loading what agents asked you…" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Needs me" })).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("reports a failed read with a retry instead of a false empty state", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.list": () => {
          throw new RpcError({ code: "UNAVAILABLE", message: "down", retryable: true });
        },
      }),
    });
    expect(await screen.findByText("Couldn't load this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("No agent is waiting on you right now.")).toBeNull();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("explains a refused read without a retry", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.list": () => {
          throw new RpcError({ code: "PERMISSION_DENIED", message: "no", details: { relayCode: "interaction_forbidden" } });
        },
      }),
    });
    expect(await screen.findByText("You don't have access to this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("reads nothing while the server does not serve the Inbox, and in a demo", async () => {
    for (const inbox of ["gated", "demo"] as const) {
      const { request, unmount } = renderScreen(InboxScreen, {
        path: "/inbox",
        capabilities: { ...LIVE, inbox },
        handlers: handlers(),
      });
      await screen.findByText("Nothing needs you");
      expect(request.mock.calls.some(([method]) => method === "interaction.list")).toBe(false);
      expect(screen.queryByText("Asked by agents")).toBeNull();
      unmount();
    }
  });

  it("shows the list in Vietnamese", async () => {
    renderScreen(InboxScreen, { path: "/inbox", capabilities: LIVE, handlers: handlers(), locale: "vi" });
    expect(await screen.findByRole("heading", { name: "Agent đang hỏi bạn" })).toBeTruthy();
    expect(await screen.findByText("PHÊ DUYỆT")).toBeTruthy();
    expect(screen.getByText("CÂU HỎI")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Mở: / })).toHaveLength(2);
  });
});

describe("deciding a case", () => {
  it("approves after a named confirmation, under a fresh key and the reviewed action hash", async () => {
    const sent: Record<string, unknown>[] = [];
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.resolve": (p: unknown) => {
          sent.push(p as Record<string, unknown>);
          return { resolved: true, case: kase(CASE_A, { state: "approved" }) };
        },
      }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    expect(within(dialog).getByText("billing@acme.example")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    expect(sent).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, approve" }));
    expect(await within(dialog).findByText("Approved. The agent goes ahead.")).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ caseId: CASE_A, decision: "approve", expectedActionHash: "ah-1" });
    expect(DECISION_KEY.test(sent[0]?.idempotencyKey as string)).toBe(true);
    expect(sent[0]).not.toHaveProperty("response");
  });

  it("sends an answer to a question, trimmed, and shows it only in this dialog", async () => {
    const sent: Record<string, unknown>[] = [];
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.resolve": (p: unknown) => {
          sent.push(p as Record<string, unknown>);
          return { resolved: true, case: question({ state: "responded" }) };
        },
      }),
    });
    const dialog = await openCase("Which address should the invoice use?");
    expectBlocked(within(dialog).getByRole("button", { name: "Send answer" }), "Write an answer first.");
    fireEvent.change(within(dialog).getByLabelText("Your answer"), { target: { value: "  The Hanoi office.  " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, send" }));
    expect(await within(dialog).findByText("Answer sent. The agent continues with it.")).toBeTruthy();
    expect(within(dialog).getByText("Your answer: The Hanoi office.")).toBeTruthy();
    expect(sent[0]).toMatchObject({ caseId: CASE_Q, decision: "respond", response: "The Hanoi office." });
  });

  it("shows the case the server returned with a conflict, and the reason in plain words", async () => {
    let sends = 0;
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.resolve": () => {
          sends += 1;
          throw new RpcError({
            code: "FAILED_PRECONDITION",
            message: "This case was already decided.",
            details: {
              relayCode: "interaction_conflict",
              reason: "already_resolved",
              // As the server answers it (snake_case), which every host passes on.
              case: {
                id: CASE_A,
                kind: "approval",
                state: "denied",
                action_hash: "ah-1",
                action_summary: "Send the March invoice to Acme",
                action_facts: [{ label: "Recipient", value: "billing@other.example" }],
                can_decide: true,
              },
            },
          });
        },
      }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, approve" }));
    expect(await within(dialog).findByText("Someone already decided this request, so your decision was not recorded.")).toBeTruthy();
    expect(within(dialog).getByText("Now: Denied")).toBeTruthy();
    expect(within(dialog).getByText("billing@other.example")).toBeTruthy();
    expect(within(dialog).queryByText("billing@acme.example")).toBeNull();
    // The one next step is to close; nothing offers the same decision again.
    expect(within(dialog).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Review again" })).toBeNull();
    expect(sends).toBe(1);
  });

  for (const [label, error, copy] of [
    ["not found", () => new RpcError({ code: "NOT_FOUND", message: "gone" }), caseMessages.en.gone],
    [
      "refused",
      () =>
        new RpcError({ code: "PERMISSION_DENIED", message: "no", details: { relayCode: "interaction_forbidden", reason: "forbidden" } }),
      caseMessages.en["refused.access"],
    ],
    ["no longer a member", () => new RpcError({ code: "TENANT_ACCESS_REVOKED", message: "removed" }), caseMessages.en.openNotMember],
  ] as const) {
    it(`says so when the opened case's read answers ${label}, and offers no decision`, async () => {
      const { request } = renderScreen(InboxScreen, {
        path: "/inbox",
        capabilities: LIVE,
        handlers: handlers({
          "interaction.get": () => {
            throw error();
          },
        }),
      });
      const dialog = await openCase("Send the March invoice to Acme");
      expect(await within(dialog).findByText(copy, undefined, { timeout: 4000 })).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "Approve" })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "Deny" })).toBeNull();
      fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(request.mock.calls.filter(([m]) => m === "interaction.resolve")).toHaveLength(0);
    });
  }

  for (const locale of ["en", "vi"] as const) {
    it(`reports a detail it cannot read as unreadable, not as gone, and reads it again on request (${locale})`, async () => {
      let readable = false;
      const { request } = renderScreen(InboxScreen, {
        path: "/inbox",
        capabilities: LIVE,
        locale,
        // What a host hands over when the server's answer is not a case, then a readable one.
        handlers: handlers({ "interaction.get": () => (readable ? { case: kase(CASE_A) } : { case: { state: "pending" } }) }),
      });
      const copy = caseMessages[locale];
      fireEvent.click(await screen.findByRole("button", { name: `${copy.open}: Send the March invoice to Acme` }));
      const dialog = await screen.findByRole("dialog");
      expect(await within(dialog).findByText(workMessages[locale].unreadable)).toBeTruthy();
      expect(within(dialog).queryByText(copy.gone)).toBeNull();
      expect(within(dialog).queryByRole("button", { name: copy.approve })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: copy.deny })).toBeNull();
      readable = true;
      fireEvent.click(within(dialog).getByRole("button", { name: readMessages[locale].retry }));
      expect(await within(dialog).findByRole("button", { name: copy.approve })).toBeTruthy();
      expect(within(dialog).queryByText(workMessages[locale].unreadable)).toBeNull();
      expect(request.mock.calls.filter(([m]) => m === "interaction.resolve")).toHaveLength(0);
    });
  }

  it("still says a case of a kind this app does not show is no longer available", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({ "interaction.get": () => ({ case: null }) }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    expect(await within(dialog).findByText(caseMessages.en.gone)).toBeTruthy();
  });

  it("sends a question with set options back to its conversation instead of taking a typed answer", async () => {
    const choice = () => question({ actionKind: "ui_action.choice" });
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({ "interaction.list": () => ({ cases: [choice()], more: false }), "interaction.get": () => ({ case: choice() }) }),
    });
    const dialog = await openCase("Which address should the invoice use?");
    expect(await within(dialog).findByText(caseMessages.en.choiceTitle)).toBeTruthy();
    expect(within(dialog).queryByLabelText("Your answer")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Send answer" })).toBeNull();
  });

  it("offers another read, not the conversation, when a choice's options could not be read", async () => {
    const listed = question({ actionKind: "ui_action.choice" });
    let reachable = false;
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.list": () => ({ cases: [listed], more: false }),
        "interaction.get": () => {
          if (!reachable) throw new RpcError({ code: "UNAVAILABLE", message: "m" });
          return { case: { ...listed, choice: { title: "Pick a plan", body: "", multi: false, options: [{ id: "a", label: "Alpha" }] } } };
        },
      }),
    });
    const dialog = await openCase("Which address should the invoice use?");
    const retry = await within(dialog).findByRole("button", { name: "Try again" }, { timeout: 4000 });
    expect(within(dialog).queryByText(caseMessages.en.choiceBody)).toBeNull();
    reachable = true;
    fireEvent.click(retry);
    expect(await within(dialog).findByRole("radio", { name: /Alpha/ })).toBeTruthy();
  });

  it("answers a choice whose options the detail carries with the picked ids", async () => {
    const choice = {
      title: "Pick a plan",
      body: "Which one?",
      multi: true,
      options: [
        { id: "pro", label: "Pro", description: "Paid" },
        { id: "free", label: "Free", description: "" },
      ],
    };
    const listed = question({ actionKind: "ui_action.choice" });
    const sent: Record<string, unknown>[] = [];
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.list": () => ({ cases: [listed], more: false }),
        "interaction.get": () => ({ case: { ...listed, choice } }),
        "interaction.resolve": (p: unknown) => {
          sent.push(p as Record<string, unknown>);
          return { resolved: true, case: { ...listed, state: "responded", response: "pro,free" } };
        },
      }),
    });
    const dialog = await openCase("Which address should the invoice use?");
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Free/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Pro/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: caseMessages.en.sendAnswer }));
    expect(within(dialog).getByText("Pro, Free")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: caseMessages.en.confirmAnswerBtn }));
    expect(await within(dialog).findByText("Your answer: Pro, Free")).toBeTruthy();
    expect(sent[0]).toMatchObject({ decision: "respond", response: "pro,free", expectedActionHash: "ah-1" });
  });

  it("offers a review of the changed case, whose new hash a new decision sends under a new key", async () => {
    const sent: Record<string, unknown>[] = [];
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.resolve": (p: unknown) => {
          sent.push(p as Record<string, unknown>);
          if (sent.length === 1) {
            throw new RpcError({
              code: "FAILED_PRECONDITION",
              message: "changed",
              details: {
                relayCode: "interaction_conflict",
                reason: "action_mismatch",
                // A host passes on the case as the server answered it (snake_case).
                case: {
                  id: CASE_A,
                  kind: "approval",
                  state: "pending",
                  agent_name: "Billing agent",
                  action_hash: "ah-2",
                  action_summary: "Send the April invoice to Acme",
                  action_facts: [],
                  can_decide: true,
                },
              },
            });
          }
          return { resolved: true, case: kase(CASE_A, { state: "denied", actionHash: "ah-2" }) };
        },
      }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Deny" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, deny" }));
    expect(await within(dialog).findByText(/This request changed after you opened it/)).toBeTruthy();
    // The refusal shows the case as the server returned it, not the one opened.
    expect(within(dialog).getByRole("heading", { name: "Send the April invoice to Acme" })).toBeTruthy();
    expect(within(dialog).queryByRole("heading", { name: "Send the March invoice to Acme" })).toBeNull();
    expect(within(dialog).queryByText("billing@acme.example")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Deny" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Review again" }));
    expect(await within(dialog).findByRole("heading", { name: "Send the April invoice to Acme" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Deny" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, deny" }));
    expect(await within(dialog).findByText("Denied. The agent was told no.")).toBeTruthy();
    expect(sent.map((s) => s.expectedActionHash)).toEqual(["ah-1", "ah-2"]);
    expect(sent[0]?.idempotencyKey).not.toBe(sent[1]?.idempotencyKey);
  });

  it("reconciles an unknown outcome by reading the case again, never by sending again", async () => {
    let sends = 0;
    let reads = 0;
    const { request } = renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.resolve": () => {
          sends += 1;
          throw new RpcError({ code: "INTERNAL", message: "no answer" });
        },
        "interaction.get": () => {
          reads += 1;
          return { case: kase(CASE_A) };
        },
      }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    const before = reads;
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, approve" }));
    expect(
      await within(dialog).findByText("Your decision was not recorded: the request is still waiting. You can decide again."),
    ).toBeTruthy();
    expect(reads).toBeGreaterThan(before);
    expect(sends).toBe(1);
    expect(request.mock.calls.filter(([m]) => m === "interaction.resolve")).toHaveLength(1);
    // Deciding again goes back to the review: nothing is sent until the person confirms again.
    fireEvent.click(within(dialog).getByRole("button", { name: "Decide again" }));
    expect(within(dialog).getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(sends).toBe(1);
  });

  it("says what the server now shows when an unknown outcome did apply", async () => {
    let decided = false;
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.resolve": () => {
          decided = true;
          throw new RpcError({ code: "UNAVAILABLE", message: "busy" });
        },
        "interaction.get": () => ({ case: kase(CASE_A, decided ? { state: "approved" } : {}) }),
      }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, approve" }));
    expect(await within(dialog).findByText("The request is now: Approved.")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Decide again" })).toBeNull();
  });

  it("explains a refused decision and a case that is gone in human words", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.resolve": (p: unknown) => {
          if ((p as { decision: string }).decision === "deny") throw new RpcError({ code: "NOT_FOUND", message: "gone" });
          throw new RpcError({
            code: "PERMISSION_DENIED",
            message: "no",
            details: { relayCode: "interaction_forbidden", reason: "approver_not_authorized" },
          });
        },
      }),
    });
    let dialog = await openCase("Send the March invoice to Acme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, approve" }));
    expect(await within(dialog).findByText("You can't decide this request. Dewee asked other people to decide it.")).toBeTruthy();
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    dialog = await openCase("Send the March invoice to Acme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Deny" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, deny" }));
    expect(await within(dialog).findByText(/This request is no longer available/)).toBeTruthy();
  });

  it("offers only deny when part of the action is withheld", async () => {
    const withheld = kase(CASE_A, { actionFacts: [{ label: "Plan", value: "90000 bytes", withheld: true }] });
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.list": () => ({ cases: [withheld], more: false }),
        "interaction.get": () => ({ case: withheld }),
      }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    expect(within(dialog).getByText("Too large to show here (90000 bytes). You can only deny it.")).toBeTruthy();
    expectBlocked(within(dialog).getByRole("button", { name: "Approve" }), /too large to show/);
    expect(within(dialog).getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("lists and counts only cases this person can still decide", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({
        "interaction.list": () => ({
          cases: [
            kase(CASE_A),
            question({ canDecide: false }),
            kase("1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d", { actionSummary: "Past due", deadline: Date.now() - 1000 }),
          ],
          more: false,
        }),
      }),
    });
    expect(await screen.findByText("Send the March invoice to Acme")).toBeTruthy();
    expect(screen.queryByText("Which address should the invoice use?")).toBeNull();
    expect(screen.queryByText("Past due")).toBeNull();
    expect(screen.getByRole("tab", { name: "Needs me 1" })).toBeTruthy();
  });

  it("leaves the section out, and keeps the others' count, when the server does not serve cases", async () => {
    for (const code of ["NOT_FOUND", "NOT_IMPLEMENTED"] as const) {
      const { unmount } = renderScreen(InboxScreen, {
        path: "/inbox",
        capabilities: LIVE,
        handlers: handlers({
          "interaction.list": () => {
            throw new RpcError({ code, message: "not served" });
          },
        }),
      });
      expect(await screen.findByText("Nothing needs you", undefined, { timeout: 4000 })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Needs me 0" })).toBeTruthy();
      expect(screen.queryByText("Asked by agents")).toBeNull();
      expect(screen.queryByText("Couldn't load this")).toBeNull();
      unmount();
    }
  });

  it("shows a pending state while Dewee confirms, and nothing as decided", async () => {
    let answer: (v: unknown) => void = () => {};
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: LIVE,
      handlers: handlers({ "interaction.resolve": () => new Promise((r) => (answer = r)) }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes, approve" }));
    expect(await within(dialog).findByText("Sending your decision…")).toBeTruthy();
    expect(within(dialog).queryByText("Approved. The agent goes ahead.")).toBeNull();
    await act(async () => answer({ resolved: true, case: kase(CASE_A, { state: "approved" }) }));
    expect(await within(dialog).findByText("Approved. The agent goes ahead.")).toBeTruthy();
  });
});

describe("the trace behind a case", () => {
  const TRACE = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const WITH_AUDIT = { ...LIVE, audit: "live" } as const;
  const traced = (extra: Record<string, unknown> = {}) =>
    handlers({
      "interaction.list": () => ({ cases: [kase(CASE_A, { traceId: TRACE }), question({ traceId: TRACE })], more: false }),
      "interaction.get": (p: unknown) => ({
        case: (p as { caseId: string }).caseId === CASE_Q ? question({ traceId: TRACE }) : kase(CASE_A, { traceId: TRACE }),
      }),
      ...extra,
    });
  const link = (dialog: HTMLElement) => within(dialog).queryByRole("link", { name: "See what led to this" });

  it("links to the trace where the Audit log is on, and reads nothing from it before that", async () => {
    const { request } = renderScreen(InboxScreen, { path: "/inbox", capabilities: WITH_AUDIT, handlers: traced() });
    const dialog = await openCase("Send the March invoice to Acme");
    expect(link(dialog)?.getAttribute("href")).toBe(`/audit/${TRACE}`);
    expect(request.mock.calls.some(([method]) => method === "activity.trace.get")).toBe(false);
  });

  it("offers no link where the Audit log is not live, or the server named no trace", async () => {
    const off = renderScreen(InboxScreen, { path: "/inbox", capabilities: LIVE, handlers: traced() });
    expect(link(await openCase("Send the March invoice to Acme"))).toBeNull();
    off.unmount();
    renderScreen(InboxScreen, { path: "/inbox", capabilities: WITH_AUDIT, handlers: handlers() });
    expect(link(await openCase("Send the March invoice to Acme"))).toBeNull();
  });

  it("takes the link away while a typed answer would be lost, or a decision is on its way", async () => {
    const view = renderScreen(InboxScreen, { path: "/inbox", capabilities: WITH_AUDIT, handlers: traced() });
    const asked = await openCase("Which address should the invoice use?");
    const box = within(asked).getByRole("textbox");
    expect(link(asked)).toBeTruthy();
    fireEvent.change(box, { target: { value: "The Hanoi office" } });
    expect(link(asked)).toBeNull();
    fireEvent.change(box, { target: { value: "" } });
    expect(link(asked)).toBeTruthy();
    view.unmount();

    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: WITH_AUDIT,
      handlers: traced({ "interaction.resolve": () => new Promise(() => {}) }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(dialog).getByRole("button", { name: caseMessages.en.confirmApproveBtn }));
    await waitFor(() => expect(link(dialog)).toBeNull());
  });

  it("offers no link once the case is no longer this person's to see", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: WITH_AUDIT,
      handlers: traced({
        "interaction.get": () => {
          throw new RpcError({ code: "NOT_FOUND", message: "" });
        },
      }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    await waitFor(() => expect(link(dialog)).toBeNull(), { timeout: 4000 });
  });

  it("offers no link when the case comes back in a shape this app cannot read", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: WITH_AUDIT,
      handlers: traced({ "interaction.get": () => ({}) }),
    });
    const dialog = await openCase("Send the March invoice to Acme");
    await waitFor(() => expect(link(dialog)).toBeNull(), { timeout: 4000 });
  });

  it("opens the request again when its history entry is returned to, and not after it was closed", async () => {
    const { router } = renderScreen(InboxScreen, {
      path: "/inbox?tab=needs-me",
      capabilities: WITH_AUDIT,
      strict: true,
      handlers: traced(),
    });
    const entry = () => router.state.location;
    await openCase("Send the March invoice to Acme");
    expect(entry().search).toBe("?tab=needs-me");
    const state = entry().state;
    cleanup();

    const back = renderScreen(InboxScreen, { path: "/inbox", state, capabilities: WITH_AUDIT, strict: true, handlers: traced() });
    const again = await screen.findByRole("dialog");
    expect(within(again).getByText("Send the March invoice to Acme")).toBeTruthy();
    fireEvent.click(within(again).getAllByRole("button", { name: "Close" })[0] as HTMLElement);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(back.router.state.location.state).not.toHaveProperty("openCase");
  });

  it("opens nothing over what the person moved on to while the list was still being read", async () => {
    const state = { ...reviewLinkState(scopeOf({ user: WORK_TEST_USER, workspace: WORK_TEST_WORKSPACE })), openCase: CASE_A };
    const approval = {
      id: "apv-1",
      commandSummary: "Send restock quote",
      command: "python send_quote.py",
      approveAllowed: true,
      agentId: "agent-1",
      riskClass: "external_send",
      status: "pending",
      createdAt: Date.now() - 60_000,
      expiresAt: Date.now() + 3_600_000,
    };
    const arrive = () => {
      let answer = () => {};
      const late = new Promise((resolve) => {
        answer = () => resolve({ cases: [kase(CASE_A, { traceId: TRACE })], more: false });
      });
      const view = renderScreen(InboxScreen, {
        path: "/inbox",
        state,
        capabilities: WITH_AUDIT,
        handlers: traced({ "interaction.list": () => late, "exec.approval.list": () => ({ pending: [approval] }) }),
      });
      return { view, answer: () => act(async () => answer()) };
    };

    const tab = arrive();
    fireEvent.click(await screen.findByRole("tab", { name: /^Waiting/ }));
    await tab.answer();
    // Back on Needs me the late list shows, so it did arrive.
    fireEvent.click(screen.getByRole("tab", { name: /^Needs me/ }));
    await screen.findByText("Send the March invoice to Acme");
    expect(screen.queryByRole("dialog")).toBeNull();
    tab.view.unmount();

    const review = arrive();
    fireEvent.click(await screen.findByRole("button", { name: /^Review/ }));
    await screen.findByRole("dialog", { name: "Dewee approval" });
    await review.answer();
    await screen.findByText("Send the March invoice to Acme");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Dewee approval" })).toBeTruthy();
    review.view.unmount();

    // The command palette and shortcut help sit outside the screen.
    const overlay = render(
      <Dialog open onClose={() => {}} title="Shortcuts">
        <p>Shortcut list</p>
      </Dialog>,
    );
    const palette = arrive();
    await screen.findByRole("button", { name: /^Review/, hidden: true });
    await palette.answer();
    await screen.findByText("Send the March invoice to Acme");
    expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
    overlay.unmount();
  });

  it("opens nothing on arrival for another session, or once the request left the list", async () => {
    const other = renderScreen(InboxScreen, {
      path: "/inbox",
      state: { workScope: "another-session", openCase: CASE_A },
      capabilities: WITH_AUDIT,
      handlers: traced(),
    });
    await screen.findByText("Send the March invoice to Acme");
    expect(screen.queryByRole("dialog")).toBeNull();
    other.unmount();

    const state = { ...reviewLinkState(scopeOf({ user: WORK_TEST_USER, workspace: WORK_TEST_WORKSPACE })), openCase: CASE_A };
    renderScreen(InboxScreen, {
      path: "/inbox",
      state,
      capabilities: WITH_AUDIT,
      handlers: traced({ "interaction.list": () => ({ cases: [question()], more: false }) }),
    });
    await screen.findByText("Which address should the invoice use?");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("case outcome and parsing", () => {
  it("reads a reused key as an unknown outcome and an unknown conflict reason generically", () => {
    const conflict = (reason?: string) =>
      new RpcError({
        code: "FAILED_PRECONDITION",
        message: "",
        details: { relayCode: "interaction_conflict", ...(reason ? { reason } : {}) },
      });
    expect(caseOutcome(conflict("idempotency_key_reused"), "connected")).toEqual({ kind: "unknown" });
    expect(caseOutcome(conflict("case_expired"), "connected")).toEqual({ kind: "conflict", reason: "expired", case: null });
    expect(caseOutcome(conflict(), "connected")).toEqual({ kind: "conflict", case: null });
    expect(caseOutcome(new RpcError({ code: "FAILED_PRECONDITION", message: "" }), "connected")).toEqual({ kind: "unknown" });
  });

  it("drops a takeover and anything without an id", () => {
    expect(parseCase(kase(CASE_A, { kind: "takeover" }))).toBeNull();
    expect(parseCase({ kind: "approval" })).toBeNull();
    expect(parseCase(kase(CASE_A))?.deadline).toBeInstanceOf(Date);
  });

  it("has every message in English and Vietnamese", () => {
    expect(Object.keys(caseMessages.vi).sort()).toEqual(Object.keys(caseMessages.en).sort());
  });
});
