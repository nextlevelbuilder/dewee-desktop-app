// @vitest-environment jsdom
import { DEMO_CAPABILITIES, Emitter, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changesOf, reloadChanges } from "../../features/agents/admin";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import { announceSignOut } from "../../features/conversation/verified-key";
import { type SignInAdapter, SignInAdapterProvider } from "../../features/start/sign-in-adapter";
import type { SignedInAccount } from "../../features/start/sign-in-flow";
import { useSession } from "../../shell/session";
import { AgentList } from "./agent-list";
import { PendingChanges } from "./pending-changes";
import { PermissionsDialog } from "./permissions-dialog";
import { blockedBy, changeFor, emptiesAllowList, tierOf } from "./tool-tiers";

const ACCOUNT = {
  id: "acc-1",
  server: "https://app.dewee.sh",
  where: "cloud",
  origin: "https://app.dewee.sh",
  user: { id: "me", name: "Duy" },
  workspace: { id: "ws1", name: "Acme" },
} as unknown as SignedInAccount;

const adapter = (() => {
  const sessions = new Emitter<void>();
  const session = { status: "signed-in", account: ACCOUNT };
  return { getSession: () => session, subscribe: (l: () => void) => sessions.on(l) } as unknown as SignInAdapter;
})();

const APPROVAL = "00000000-0000-4000-8000-0000000000b1";
const PENDING = { approval: { status: "pending", approval_id: APPROVAL, decision_deadline: "2099-12-22T08:00:00Z" } };
const POLICY = { profile: "coding", allow: [], deny: ["group:runtime"], also_allow: [] };
const caseIs = (state: string) => () => ({ case: { id: APPROVAL, kind: "approval", state } });
const refuse = (relayCode: string) => new RpcError({ code: "INVALID_REQUEST", message: "server words", details: { relayCode } });

type Params = { body: Record<string, unknown>; idempotencyKey: string };

/** A tools route: a preview for `validate_only`, else whatever `apply` answers. */
function tools(apply: (body: Record<string, unknown>) => unknown) {
  return vi.fn((raw: unknown) => {
    const { body } = raw as Params;
    if (!body.validate_only) return apply(body);
    const result = body.deny_add ? { ...POLICY, deny: [...POLICY.deny, ...(body.deny_add as string[])] } : POLICY;
    return { validateOnly: true, agentId: "helper", version: "v1", current: POLICY, result };
  });
}

function render(element: ReactElement, handlers: Handlers, admin: "live" | "forbidden" = "live") {
  return renderScreen(<SignInAdapterProvider adapter={adapter}>{element}</SignInAdapterProvider>, {
    handlers,
    capabilities: { ...DEMO_CAPABILITIES, "agent-admin": admin === "live" ? "live" : "dark", inbox: "live" },
    reasons: admin === "forbidden" ? { "agent-admin": "forbidden" } : undefined,
  });
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const pendingList = <PendingChanges onReview={() => {}} />;
const dialog = <PermissionsDialog agentId="helper" name="Helper" onClose={() => {}} />;
const sends = (request: { mock: { calls: unknown[][] } }, method: string) =>
  request.mock.calls
    .filter((c) => c[0] === method)
    .map((c) => c[1] as Params)
    .filter((p) => !p.body.validate_only);

async function askToDenyWeb() {
  fireEvent.change(await screen.findByRole("combobox", { name: /web/i }), { target: { value: "never" } });
  press("Review");
  await screen.findByRole("button", { name: "Send for approval" });
  press("Send for approval");
}

beforeEach(() => {
  localStorage.clear();
  reloadChanges();
  useSession.getState().setSession({ id: "me", name: "Duy" }, { id: "ws1", name: "Acme" });
});
afterEach(() => {
  cleanup();
  return announceSignOut(ACCOUNT);
});

describe("creating an agent", () => {
  it("previews without changing anything, then holds the request for approval under one key", async () => {
    const create = vi.fn((raw: unknown) => {
      const { body } = raw as Params;
      return body.validate_only ? { validateOnly: true, params: { name: body.name, model: "m-1" } } : PENDING;
    });
    const { request } = render(<AgentList agents={[]} loading={false} />, { "agents.create": create });
    press("New agent");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: " Ledger " } });
    fireEvent.change(screen.getByLabelText(/budget/i), { target: { value: "12.50" } });
    press("Review");
    await screen.findByText("m-1");
    expect(sends(request, "agents.create")).toEqual([]);
    press("Send for approval");
    await waitFor(() => expect(sends(request, "agents.create")).toHaveLength(1));
    expect(sends(request, "agents.create")[0]?.body).toEqual({ name: "Ledger", budget_monthly_cents: 1250 });
    await waitFor(() => expect(changesOf(Object.keys(stored())[0] ?? null)[0]?.approval?.id).toBe(APPROVAL));
  });

  it("tells a member why, with nothing to press", () => {
    const { request } = render(<AgentList agents={[]} loading={false} />, {}, "forbidden");
    expect(button("New agent").getAttribute("aria-disabled")).toBe("true");
    screen.getByText("Only workspace owners and admins can create or change agents.");
    press("New agent");
    expect(request.mock.calls).toEqual([]);
  });
});

const stored = () => JSON.parse(localStorage.getItem("dewee:agent-changes") ?? "{}") as Record<string, unknown[]>;

describe("changing permissions", () => {
  it("sends the reviewed version, and rereads after a version conflict without keeping the request", async () => {
    const write = tools(() => {
      throw refuse("response_conflict");
    });
    const { request } = render(dialog, { "agents.tools.write": write });
    await askToDenyWeb();
    await screen.findByRole("alert");
    expect(sends(request, "agents.tools.write")[0]?.body).toEqual({ deny_add: ["group:web"], expected_version: "v1" });
    expect(stored()).toEqual({});
    // Back on the choices, read from the server again.
    await waitFor(() => expect((screen.getByRole("combobox", { name: /web/i }) as HTMLSelectElement).value).toBe("default"));
    expect(write.mock.calls.filter((c) => Object.keys((c[0] as Params).body).join() === "validate_only")).toHaveLength(2);
  });

  it("keeps a request waiting across a restart and applies it under the same key once approved", async () => {
    const write = tools((body) => (body.approval_id ? { ok: true, agentId: "helper" } : PENDING));
    let state = "pending";
    const handlers: Handlers = { "agents.tools.write": write, "interaction.get": () => caseIs(state)() };
    const first = render(dialog, handlers);
    await askToDenyWeb();
    await screen.findByRole("status");
    const key = sends(first.request, "agents.tools.write")[0]?.idempotencyKey;
    cleanup();
    reloadChanges();
    state = "approved";
    const second = render(pendingList, handlers);
    fireEvent.click(await screen.findByRole("button", { name: /apply/i }));
    await waitFor(() => expect(stored()).toEqual({}));
    const applied = sends(second.request, "agents.tools.write")[0];
    expect(applied?.idempotencyKey).toBe(key);
    expect(applied?.body).toEqual({ deny_add: ["group:web"], expected_version: "v1", approval_id: APPROVAL });
  });

  it("offers nothing but dismissal once the approval is denied", async () => {
    const write = tools(() => PENDING);
    const handlers: Handlers = { "agents.tools.write": write, "interaction.get": caseIs("denied") };
    const first = render(dialog, handlers);
    await askToDenyWeb();
    await waitFor(() => expect(Object.keys(stored())).toHaveLength(1));
    cleanup();
    const second = render(pendingList, handlers);
    await screen.findByRole("button", { name: "Dismiss" });
    expect(screen.queryByRole("button", { name: /apply|send again/i })).toBeNull();
    press("Dismiss");
    expect(stored()).toEqual({});
    expect(sends(second.request, "agents.tools.write")).toEqual([]);
    expect(sends(first.request, "agents.tools.write")).toHaveLength(1);
  });

  it("keeps the key of a request whose answer was lost, and discards it on sign-out", async () => {
    const write = tools(() => {
      throw new Error("lost");
    });
    const { request } = render(dialog, { "agents.tools.write": write });
    await askToDenyWeb();
    await screen.findByRole("status");
    const [kept] = Object.values(stored())[0] as { key: string }[];
    expect(kept?.key).toBe(sends(request, "agents.tools.write")[0]?.idempotencyKey);
    return act(() => announceSignOut(ACCOUNT)).then(() => expect(stored()).toEqual({}));
  });
});

const owner = "kept";

/** Sends the change to deny web, then shows the waiting list over the same handlers. */
async function waitingChange(handlers: Handlers) {
  render(dialog, handlers);
  await askToDenyWeb();
  await screen.findByRole("status");
  cleanup();
  reloadChanges();
  return render(pendingList, handlers);
}

describe("a resend the server answers with a conflict", () => {
  const conflicted = (version: string, result: unknown) =>
    vi.fn((raw: unknown) => {
      const { body } = raw as Params;
      if (body.approval_id) throw refuse("response_conflict");
      if (!body.validate_only) return PENDING;
      // The first preview and the review read v1; the recheck after the conflict reads `version`.
      const asked = !!stored()[Object.keys(stored())[0] ?? owner];
      return { validateOnly: true, version: asked ? version : "v1", current: POLICY, result: asked ? result : POLICY_WITHOUT_WEB };
    });
  const POLICY_WITHOUT_WEB = { ...POLICY, deny: [...POLICY.deny, "group:web"] };

  it.each([
    ["the version has not moved", "v1", POLICY_WITHOUT_WEB, "Dewee didn't confirm what happened. Sending it again is safe."],
    ["the rules moved and the change is still to be made", "v2", POLICY_WITHOUT_WEB, /so it was not applied/],
  ])("says what is known when %s", async (_, version, result, says) => {
    await waitingChange({ "agents.tools.write": conflicted(version, result), "interaction.get": caseIs("approved") });
    fireEvent.click(await screen.findByRole("button", { name: "Apply the change" }));
    await screen.findByText(says);
    expect(Object.values(stored())[0]).toHaveLength(1);
  });

  it("reports rules already as asked, and keeps nothing", async () => {
    await waitingChange({ "agents.tools.write": conflicted("v2", POLICY), "interaction.get": caseIs("approved") });
    fireEvent.click(await screen.findByRole("button", { name: "Apply the change" }));
    await screen.findByText("These permissions are already in place.");
    expect(stored()).toEqual({});
  });

  it("never calls a create unapplied", async () => {
    let held = false;
    const create = vi.fn((raw: unknown) => {
      const { body } = raw as Params;
      if (body.validate_only) return { validateOnly: true, params: {} };
      if (held) throw refuse("response_conflict");
      held = true;
      return PENDING;
    });
    const handlers: Handlers = { "agents.create": create, "interaction.get": caseIs("approved") };
    render(<AgentList agents={[]} loading={false} />, handlers);
    press("New agent");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ledger" } });
    press("Review");
    fireEvent.click(await screen.findByRole("button", { name: "Send for approval" }));
    await screen.findByText(/Sent. It waits/);
    cleanup();
    render(pendingList, handlers);
    fireEvent.click(await screen.findByRole("button", { name: "Create the agent" }));
    await screen.findByText("Dewee didn't confirm what happened. Sending it again is safe.");
    expect(screen.queryByText(/not applied/)).toBeNull();
  });
});

describe("a waiting request", () => {
  it("is asked for again under a new key once its approval is refused", async () => {
    const write = tools((body) => {
      if (body.approval_id) throw refuse("forbidden");
      return PENDING;
    });
    const { request } = await waitingChange({ "agents.tools.write": write, "interaction.get": caseIs("approved") });
    const before = (Object.values(stored())[0] as { key: string }[])[0]?.key;
    fireEvent.click(await screen.findByRole("button", { name: "Apply the change" }));
    fireEvent.click(await screen.findByRole("button", { name: "Ask again" }));
    await waitFor(() => expect(sends(request, "agents.tools.write")).toHaveLength(2));
    const again = sends(request, "agents.tools.write")[1];
    expect(again?.idempotencyKey).not.toBe(before);
    expect(again?.body).toEqual({ deny_add: ["group:web"], expected_version: "v1" });
    await waitFor(() => expect((Object.values(stored())[0] as { key: string }[]).map((c) => c.key)).toEqual([again?.idempotencyKey]));
  });

  it("keeps the old card from applying while its replacement is being sent, and after it is refused", async () => {
    let answer: (error: unknown) => void = () => {};
    let asked = false;
    const write = tools((body) => {
      if (body.approval_id) {
        asked = true;
        throw refuse("forbidden");
      }
      if (!asked) return PENDING;
      return new Promise((_, reject) => {
        answer = reject;
      }) as never;
    });
    await waitingChange({ "agents.tools.write": write, "interaction.get": caseIs("approved") });
    fireEvent.click(await screen.findByRole("button", { name: "Apply the change" }));
    fireEvent.click(await screen.findByRole("button", { name: "Ask again" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sending…" }).length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: "Apply the change" })).toBeNull();
    await act(async () => answer(refuse("rate_limited")));
    expect(await screen.findByRole("button", { name: "Ask again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Apply the change" })).toBeNull();
  });

  it("stays spent, and is not asked for twice, after leaving the screen or restarting", async () => {
    let asked = false;
    const write = tools((body) => {
      if (body.approval_id) {
        asked = true;
        throw refuse("forbidden");
      }
      if (!asked) return PENDING;
      return new Promise(() => {}) as never;
    });
    const handlers = { "agents.tools.write": write, "interaction.get": caseIs("approved") };
    await waitingChange(handlers);
    fireEvent.click(await screen.findByRole("button", { name: "Apply the change" }));
    await screen.findByRole("button", { name: "Ask again" });
    const remount = () => {
      cleanup();
      reloadChanges();
      return render(pendingList, handlers);
    };
    remount();
    expect(screen.queryByRole("button", { name: "Apply the change" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask again" }));
    // Away and back while the new request is still on its way.
    cleanup();
    render(pendingList, handlers);
    expect(screen.queryByRole("button", { name: "Apply the change" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
    for (const sending of screen.getAllByRole("button", { name: "Sending…" })) expect((sending as HTMLButtonElement).disabled).toBe(true);
  });

  it("reads the rules again when asking again meets a moved version", async () => {
    let refused = false;
    const write = vi.fn((raw: unknown) => {
      const { body } = raw as Params;
      if (body.approval_id) {
        refused = true;
        throw refuse("forbidden");
      }
      const denied = { ...POLICY, deny: [...POLICY.deny, "group:web"] };
      if (body.validate_only)
        return { validateOnly: true, version: refused ? "v2" : "v1", current: refused ? denied : POLICY, result: denied };
      if (refused) throw refuse("response_conflict");
      return PENDING;
    });
    await waitingChange({ "agents.tools.write": write, "interaction.get": caseIs("approved") });
    fireEvent.click(await screen.findByRole("button", { name: "Apply the change" }));
    fireEvent.click(await screen.findByRole("button", { name: "Ask again" }));
    await screen.findByText("These permissions are already in place.");
    await waitFor(() => expect(stored()).toEqual({}));
  });

  const pastDeadline = { approval: { ...PENDING.approval, decision_deadline: "2000-01-01T00:00:00Z" } };

  it("stays applicable past the decision deadline when the decision cannot be read", async () => {
    await waitingChange({
      "agents.tools.write": tools(() => pastDeadline),
      "interaction.get": () => {
        throw new Error("unreadable");
      },
    });
    await screen.findByText(/can't check the decision/);
    button("Apply the change");
  });

  it("lapses past the deadline while still undecided", async () => {
    await waitingChange({ "agents.tools.write": tools(() => pastDeadline), "interaction.get": caseIs("pending") });
    await screen.findByText(/no longer valid/);
    expect(screen.queryByRole("button", { name: "Apply the change" })).toBeNull();
  });

  it.each(["executing", "completed"])("does not say nothing changed once the case is %s", async (state) => {
    await waitingChange({ "agents.tools.write": tools(() => PENDING), "interaction.get": caseIs(state) });
    await screen.findByText("This may already be done. Check the result here.");
    button("Check the result");
  });
});

describe("a failed preview", () => {
  it.each([
    ["client_unavailable", /switched off/],
    ["scope_required", /Sign in again/],
    ["not_found", /no longer available/],
    ["rate_limited", /Too many requests/],
    ["upstream_unavailable", /couldn't check this. Nothing was changed/],
  ])("says why for %s, never that an outcome is in doubt", async (code, says) => {
    const create = () => {
      throw refuse(code);
    };
    render(<AgentList agents={[]} loading={false} />, { "agents.create": create });
    press("New agent");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ledger" } });
    press("Review");
    expect((await screen.findByRole("alert")).textContent).toMatch(says);
  });
});

describe("an agent with an allowed list", () => {
  it("shows what is off the list as not allowed, and a denied group as deciding for its tools", async () => {
    const policy = { profile: "coding", allow: ["read_file", "exec"], deny: ["group:runtime"], also_allow: [] };
    const write = () => ({ validateOnly: true, version: "v1", current: policy, result: policy });
    render(dialog, { "agents.tools.write": write });
    const chosen = (name: RegExp | string) => (screen.getByRole("combobox", { name }) as HTMLSelectElement).selectedOptions[0]?.textContent;
    await screen.findByText(/limited to an allowed list/);
    expect(chosen(/web/i)).toBe("Not on the allowed list");
    expect(chosen("read_file")).toBe("Listed, if the profile includes it");
    expect(chosen("exec")).toBe("Never");
    expect((screen.getByRole("combobox", { name: "exec" }) as HTMLSelectElement).disabled).toBe(true);
    screen.getByText("Blocked while “Run commands” is set to Never.");
    expect(screen.queryByText("Profile decides")).toBeNull();
  });
});

describe("tool choices", () => {
  const policy = { profile: "", allow: ["group:web"], deny: ["group:fs"], alsoAllow: [] };

  it("allows past the profile for an allow-list agent, lifting a deny through the list", () => {
    expect(changeFor(policy, { "group:fs": "allowed" })).toEqual({ allow_add: ["group:fs"], also_allow_add: ["group:fs"] });
    const limited = { profile: "coding", allow: ["read_file"], deny: [], alsoAllow: [] };
    expect(changeFor(limited, { "group:messaging": "allowed" })).toEqual({
      allow_add: ["group:messaging"],
      also_allow_add: ["group:messaging"],
    });
    expect(changeFor({ ...policy, allow: [] }, { "group:fs": "allowed" })).toEqual({
      deny_remove: ["group:fs"],
      also_allow_add: ["group:fs"],
    });
    expect(changeFor(policy, { "group:fs": "default" })).toEqual({ deny_remove: ["group:fs"] });
  });

  it("never calls a tool allowed, or left to the profile, when the lists say otherwise", () => {
    const limited = { profile: "coding", allow: ["read_file", "exec"], deny: ["group:runtime"], alsoAllow: [] };
    // On the list, but the profile may leave it out; a denied group wins over a listed name.
    expect(tierOf(limited, "read_file")).toBe("listed");
    expect(tierOf(limited, "exec")).toBe("never");
    expect(blockedBy(limited, "exec")).toBe("group:runtime");
    expect(tierOf(limited, "group:web")).toBe("default");
    expect(tierOf({ ...limited, profile: "full" }, "read_file")).toBe("allowed");
    expect(tierOf({ ...limited, allow: ["group:dewee"], deny: [] }, "group:web")).toBe("listed");
    expect(tierOf({ ...limited, deny: ["group:dewee"] }, "group:web")).toBe("never");
  });

  it("will not empty an allow list, which would let the agent use everything", () => {
    expect(emptiesAllowList(policy, { "group:web": "never" })).toBe(true);
    expect(emptiesAllowList(policy, { "group:web": "never", "group:fs": "allowed" })).toBe(false);
  });
});
