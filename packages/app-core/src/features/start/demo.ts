import type { ClientMethod, FixtureHandler } from "@dewee/core";
import { type CreatedWorkspace, type HomeSummary, registerStartDemo } from "./demo-registry";
import type { SignInSession } from "./sign-in-adapter";
import { type ServerInfo, type SignedInAccount, SignInFailure } from "./sign-in-flow";

/**
 * Demo content for sign in, onboarding and home. Only the demo module loader imports
 * this file, so stable bundles never contain it. There is no client RPC method
 * behind any of it yet, so nothing is registered as a transport handler; screens
 * receive it through the start demo registry and show a DEMO DATA marker. Hosts use
 * the reserved `.example` domain. No browser opens and no credential exists.
 */
export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = {};

/** Same sample identity the demo runtime starts with (see createDemoParts). */
const DEMO_USER = { id: "demo-duy", name: "Duy" };
const DEMO_WORKSPACE = { id: "demo-ws", name: "Nhà Sách Mây", region: "sg-1" };

/** Demo account ids; the demo runtime keys each account's shell state by them. */
export const DEMO_ACCOUNT_IDS = { cloud: "acc-cloud", selfHosted: "acc-self" } as const;

const DEMO_ACCOUNTS: readonly SignedInAccount[] = [
  { id: DEMO_ACCOUNT_IDS.cloud, user: DEMO_USER, workspace: DEMO_WORKSPACE, server: "cloud", where: "sg-1" },
  {
    id: DEMO_ACCOUNT_IDS.selfHosted,
    user: { id: "demo-duy-minhan", name: "Duy" },
    workspace: { id: "demo-ws-minhan", name: "Công ty Minh An" },
    server: "self-hosted",
    where: "dewee.minhan.example",
  },
];

const DEMO_HOME: HomeSummary = {
  needsYou: [
    { id: "n1", kind: "approval", title: "Gửi báo giá cho khách sỉ", at: "11:00", to: "/inbox" },
    { id: "n2", kind: "question", title: "Chọn kho cho combo Tết", to: "/inbox" },
    { id: "n3", kind: "review", title: "Sửa lỗi giỏ hàng combo", to: "/review" },
    { id: "n4", kind: "blocked", title: "Token Zalo OA đã hết hạn", to: "/design/states" },
  ],
  agents: [
    { id: "a1", name: "Quote Agent", activity: "đang tạo PDF báo giá", status: { kind: "progress", done: 2, total: 4 } },
    { id: "a2", name: "Code Agent", activity: "kiểm thử đã đạt", status: { kind: "review" } },
    { id: "a3", name: "Super Agent", activity: "đang chờ việc", status: { kind: "budget", pct: 38 } },
  ],
  accepted: { count: 12, medianMinutes: 130, last: "Kiểm kê kho HCM" },
  todaySource: "Lịch",
  today: [
    { at: "09:00", title: "Họp kho HCM" },
    { at: "14:00", title: "Duyệt kế hoạch Tết" },
    { at: "16:30", title: "Đơn vị vận chuyển lấy hàng" },
  ],
  rooms: [
    { id: "ops-don-hang", name: "ops-đơn-hàng", badge: { kind: "task" }, to: "/chat/ops-don-hang" },
    { id: "marketing-tet", name: "marketing-tết", badge: { kind: "unread", count: 3 }, to: "/chat/marketing-tet" },
    { id: "giao-van-shared", name: "giao-vận-shared", badge: { kind: "shared" }, to: "/shared/giao-van-shared" },
  ],
  suggestions: [{ id: "agentwiki", name: "AgentWiki", summary: "docs and knowledge graph over MCP", to: "/apps/agentwiki/install" }],
};

/** How long the demo waits before the simulated browser approval arrives. */
const APPROVAL_MS = 6000;
const LINK_LIFETIME_MS = 5 * 60_000;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const id = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(id);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

/** Simulated session: the demo runtime starts signed in as the sample account. */
let session: SignInSession = { status: "signed-in", account: DEMO_ACCOUNTS[0] as SignedInAccount };

/**
 * Accounts stored on this device, as the adapter contract has them: `begin` adds the account
 * it signs in and `signOut` removes it (the demo has no expiry or revocation). The list lives
 * in this tab's memory, like the demo session, so demo tabs do not share it: a sign-out in
 * another demo tab is never confirmed here, and this tab keeps what it holds for that account,
 * hidden, until the account signs out here. That is the safe outcome; real adapters keep one
 * list per device. Standing in for signing in again, `switchTo` also takes a sample account
 * that was signed out, and stores it again.
 */
let stored: readonly SignedInAccount[] = DEMO_ACCOUNTS;
function store(account: SignedInAccount): void {
  if (!stored.some((a) => a.id === account.id)) stored = [...stored, account];
}
const listeners = new Set<() => void>();
function setSession(next: SignInSession): void {
  session = next;
  for (const listener of listeners) listener();
}

/** Idempotent create: one workspace per key, however often it is pressed or retried. */
const workspacesByKey = new Map<string, CreatedWorkspace>();
function once(key: string, make: () => CreatedWorkspace): CreatedWorkspace {
  const existing = workspacesByKey.get(key) ?? make();
  workspacesByKey.set(key, existing);
  return existing;
}

const INVITES = [{ id: "inv-1", workspace: "Công ty Minh An" }];

registerStartDemo({
  sampleServer: "dewee.nhasachmay.example",
  otherDevice: { name: "Windows PC", daysAgo: 3 },
  // Simulated latency so loading states are visible in previews.
  home: () => wait(450).then(() => DEMO_HOME),
  workspaceOptions: () =>
    wait(300).then(() => ({
      regions: [
        { id: "sg-1", label: "Singapore (sg-1)", closest: true },
        { id: "jp-1", label: "Tokyo (jp-1)", closest: false },
      ],
      invites: INVITES,
    })),
  async createWorkspace({ name, region, key }, signal) {
    await wait(600, signal);
    return once(key, () => ({ id: `demo-ws-${key}`, name, region }));
  },
  async joinWorkspace({ inviteId, key }, signal) {
    await wait(600, signal);
    const invite = INVITES.find((i) => i.id === inviteId);
    if (!invite) throw new Error("Invite not found");
    return once(key, () => ({ id: `demo-ws-${inviteId}`, name: invite.workspace, region: "" }));
  },
  signIn: {
    async discover(origin, kind, signal) {
      await wait(600, signal);
      const host = new URL(origin).host;
      // Hosts under the reserved .invalid domain simulate an unreachable server.
      if (host.endsWith(".invalid")) throw new SignInFailure("unreachable");
      const info: ServerInfo = {
        origin,
        host,
        kind,
        version: "4.2",
        requiredVersion: "4.0",
        compatible: true,
        signInMethod: kind === "cloud" ? "Dewee account" : "Company SSO",
        privateCa: kind === "self-hosted",
        fingerprint: kind === "self-hosted" ? "SHA-256 0A:1B…E9" : undefined,
      };
      return info;
    },
    async begin(server, { signal, onWaiting }) {
      await wait(300, signal);
      onWaiting(Date.now() + LINK_LIFETIME_MS);
      await wait(APPROVAL_MS, signal);
      const known = DEMO_ACCOUNTS.find((a) => a.server === server.kind && (a.server === "cloud" || a.where === server.host));
      const account = known ?? {
        id: `acc-${server.host}`,
        user: DEMO_USER,
        workspace: DEMO_WORKSPACE,
        server: server.kind,
        where: server.host,
      };
      store(account);
      setSession({ status: "signed-in", account });
      return account;
    },
    async listAccounts() {
      return stored;
    },
    async switchTo(id, signal) {
      await wait(400, signal);
      const account = stored.find((a) => a.id === id) ?? DEMO_ACCOUNTS.find((a) => a.id === id);
      if (!account) throw new SignInFailure("failed");
      store(account);
      setSession({ status: "signed-in", account });
      return account;
    },
    getSession: () => session,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async signOut(accountId, signal) {
      await wait(300, signal);
      stored = stored.filter((a) => a.id !== accountId);
      if (session.status === "signed-in" && session.account.id === accountId) setSession({ status: "signed-out" });
    },
  },
});
