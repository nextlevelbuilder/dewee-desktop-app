import { expect } from "vitest";
import { type HostBridge, SESSION_EVENT } from "./desktop-session";

export const LAN = {
  id: "dewee.acme.example|user_lan",
  user: { id: "user_lan", name: "Lan" },
  workspace: null as { id: string; name: string } | null,
  server: "self-hosted",
  where: "dewee.acme.example",
  origin: "https://dewee.acme.example",
};
export const MINH = { ...LAN, id: "dewee.acme.example|user_minh", user: { id: "user_minh", name: "Minh" } };
export type Account = typeof LAN;
export const ws = (id: string, status: string) => ({ id, name: `Name ${id}`, role: "owner", status });
export const signal = () => new AbortController().signal;

/** What a desktop host keeps: it outlives the page, and the page's session is only what it reports. */
export function createHost(workspaces: unknown[], account: Account | null = LAN) {
  const host = {
    workspaces,
    account,
    generation: 1,
    /** Changes the host reports only when asked. */
    unheard: 0,
    fail: false,
    /** What the server answers the page's read of the list with, instead of the list. */
    malformed: null as unknown,
    /** Whether the host's own read of the list, for the open command, fails. */
    failOpen: false,
    /** Opens this workspace instead of the one asked for. */
    openInstead: null as string | null,
    /** Answers held until the test releases them, by command. */
    hold: {} as Record<string, Promise<void> | undefined>,
    calls: [] as { command: string; args?: Record<string, unknown> }[],
    emit: (_payload: unknown): void => {},
    snapshot: () => ({
      generation: host.generation + host.unheard,
      session: host.account ? { status: "signed-in", account: host.account } : { status: "signed-out" },
    }),
    /** A session change of the host's own: a sign-in, a switch, a sign-out. */
    become(next: Account | null) {
      host.account = next;
      host.generation += 1;
      host.emit(host.snapshot());
    },
  };
  const statusOf = (id: unknown) => (host.workspaces as { id: string; status: string }[]).find((w) => w.id === id)?.status;
  const isOpen = (id: unknown) => (host.workspaces as { id: string; status: string }[]).find((w) => w.id === id && w.status === "active");
  const bridge: HostBridge = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      host.calls.push({ command, args });
      const list = host.workspaces;
      const before = host.generation;
      await host.hold[command];
      switch (command) {
        case "auth_session":
          return host.snapshot() as T;
        case "auth_begin":
          host.become(host.account);
          return host.account as T;
        case "client_capabilities":
          // The server refuses a workspace that is not active, whatever is asked of it.
          if (statusOf(args?.workspaceId) === "suspended")
            throw { code: "PERMISSION_DENIED", message: "x", details: { relay_code: "workspace_inactive" } };
          return { features: { chat: { state: "on" } } } as T;
        case "client_agents":
          return { agents: [{ key: "quote", name: "Quote Agent", status: "active" }] } as T;
        case "client_sessions":
          return { sessions: [{ key: "s-1", agent_key: "quote", title: "Supplier quotes" }], total: 1 } as T;
        case "client_history":
          return { messages: [], next_before: null } as T;
        case "client_abort":
        case "client_cancel":
          return null as T;
        case "client_workspaces":
          if (host.fail) throw { code: "UNAVAILABLE", message: "x", details: { relay_code: "no_answer" } };
          return (host.malformed ?? { workspaces: list }) as T;
        case "auth_open_workspace": {
          // The rules of the Rust command (`SessionManager::open_workspace`).
          if (host.failOpen) throw { code: "UNAVAILABLE", message: "x", details: { relay_code: "no_answer" } };
          if (host.generation !== before || !host.account) throw { code: "ACCOUNT_CHANGED", message: "x" };
          const target = isOpen(args?.workspaceId);
          if (!target) throw { code: "NOT_FOUND", message: "x", details: { relay_code: "workspace_not_open" } };
          const current = host.account.workspace;
          if (current?.id === target.id) return null as T;
          if ((current?.id ?? null) !== args?.from)
            throw { code: "FAILED_PRECONDITION", message: "x", details: { relay_code: "workspace_in_use" } };
          const opened = host.openInstead ?? target.id;
          host.become({ ...host.account, workspace: { id: opened, name: `Name ${opened}` } });
          return null as T;
        }
        default:
          throw new Error(`unexpected command ${command}`);
      }
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      expect(event).toBe(SESSION_EVENT);
      host.emit = (payload) => handler(payload as T);
      return () => {};
    },
    channel: () => ({}),
    invokeBytes: () => Promise.reject(new Error("no uploads")),
  };
  return Object.assign(host, { bridge });
}

/** Holds a command's answers; the returned function lets them go. */
export function hold(host: ReturnType<typeof createHost>, command: string) {
  let release = () => {};
  host.hold[command] = new Promise((resolve) => {
    release = () => {
      host.hold[command] = undefined;
      resolve();
    };
  });
  return () => release();
}
