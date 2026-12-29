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
import { changeFor, emptiesAllowList } from "./tool-tiers";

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

describe("tool choices", () => {
  const policy = { profile: "", allow: ["group:web"], deny: ["group:fs"], alsoAllow: [] };

  it("lifts a deny through the allow list, and never names a tool in two lists for one change", () => {
    expect(changeFor(policy, { "group:fs": "allowed" })).toEqual({ allow_add: ["group:fs"] });
    expect(changeFor({ ...policy, allow: [] }, { "group:fs": "allowed" })).toEqual({
      deny_remove: ["group:fs"],
      also_allow_add: ["group:fs"],
    });
    expect(changeFor(policy, { "group:fs": "default" })).toEqual({ deny_remove: ["group:fs"] });
  });

  it("will not empty an allow list, which would let the agent use everything", () => {
    expect(emptiesAllowList(policy, { "group:web": "never" })).toBe(true);
    expect(emptiesAllowList(policy, { "group:web": "never", "group:fs": "allowed" })).toBe(false);
  });
});
