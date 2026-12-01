import { type AgentEvent, type ClientMethod, type FixtureHandler, RpcError } from "@dewee/core";
import { DEMO_AGENTS, DEMO_ME, DEMO_PEERS, seedHistories } from "./demo-data";
import { useDemoRooms } from "./demo-store";
import { onScopeChange } from "./scope";
import type { ChatMessage } from "./types";

/**
 * Demo transport handlers for agent conversations. They behave like the Gateway v3
 * methods the client calls (`chat.send` streams on the `agent` channel) but run fully
 * in memory with sample data. Loaded only by demo runtimes; every screen using them
 * shows the DEMO DATA marker.
 */

type Emit = (event: string, payload: unknown) => void;
type Wire = Record<string, unknown>;

const histories = new Map<string, Wire[]>();
const runs = new Map<string, { runId: string; cancel(): void; dispose(): void }>();
let runSeq = 0;

// Another account or workspace never sees this one's demo conversations or running answers.
onScopeChange(() => {
  for (const r of runs.values()) r.dispose();
  runs.clear();
  histories.clear();
});

function toWire(m: ChatMessage): Wire {
  const isMe = m.author.kind === "me";
  return {
    id: m.id,
    role: m.author.kind === "agent" ? "assistant" : "user",
    content: m.text,
    timestamp: m.at,
    author: { name: m.author.name, kind: m.author.kind, id: isMe ? DEMO_ME.id : undefined },
    widget: m.widget,
    forName: m.forName,
    seenBy: m.seenBy,
    edited: m.edited,
    thread: m.thread,
  };
}

function historyFor(key: string): Wire[] {
  let h = histories.get(key);
  if (!h) {
    h = (seedHistories()[key] ?? []).map(toWire);
    histories.set(key, h);
  }
  return h;
}

function requireTarget(params: unknown): { agentId: string; sessionKey: string } {
  const p = (params ?? {}) as Record<string, unknown>;
  if (typeof p.agentId !== "string" || typeof p.sessionKey !== "string" || !p.agentId || !p.sessionKey) {
    throw new RpcError({ code: "INVALID_PARAMS", message: "agentId and sessionKey are required" });
  }
  return { agentId: p.agentId, sessionKey: p.sessionKey };
}

function agentName(id: string): string {
  return DEMO_AGENTS.find((a) => a.id === id)?.name ?? "Agent";
}

/** Picks a realistic Vietnamese reply for the demo bookstore. */
export function demoReply(message: string): { tool: string; text: string } {
  const m = message.toLowerCase();
  if (m.includes("báo giá") || m.includes("quote")) {
    return {
      tool: "sheets.read_supplier_prices",
      text: "Em đã lấy bảng giá NXB quý 4. Với 500 cuốn, giá nhập 285.000 ₫/cuốn, tổng 142.500.000 ₫, giao trong 5 ngày làm việc. Em soạn sẵn email gửi nhà cung cấp, anh duyệt trong thẻ phê duyệt là em gửi ngay.",
    };
  }
  if (m.includes("kho") || m.includes("tồn") || m.includes("stock")) {
    return {
      tool: "kho_hang.read_stock",
      text: "Tồn kho hiện tại: Kho HCM 627 cuốn, Kho HN 1.238 cuốn. Có 3 đầu sách ở HCM dưới mức đặt lại 150 cuốn; “Đắc Nhân Tâm” thấp nhất với 120 cuốn. Anh muốn em lập phiếu chuyển kho từ HN sang không?",
    };
  }
  return {
    tool: "workspace.search",
    text: "Em đã xem qua dữ liệu của cửa hàng. Hôm nay có 18 đơn mới, 7 đơn chờ giao và 1 báo giá đang chờ anh duyệt. Anh cần em làm gì tiếp: lập báo giá, kiểm tra tồn kho hay tóm tắt đơn hàng?",
  };
}

function stream(agentId: string, sessionKey: string, message: string, emit: Emit): string {
  const runId = `demo-run-${++runSeq}`;
  const { tool, text } = demoReply(message);
  const words = text.split(/(?<= )/);
  const timers: ReturnType<typeof setTimeout>[] = [];
  let sent = "";
  const ev = (type: AgentEvent["type"], payload?: AgentEvent["payload"]) => emit("agent", { type, runId, agentId, sessionKey, payload });
  const finish = (cancelled: boolean) => {
    for (const t of timers) clearTimeout(t);
    runs.delete(sessionKey);
    if (sent.trim()) {
      historyFor(sessionKey).push({
        id: runId,
        role: "assistant",
        content: sent,
        timestamp: Date.now(),
        author: { name: agentName(agentId), kind: "agent" },
      });
    }
    ev(cancelled ? "run.cancelled" : "run.completed");
  };
  let t = 150;
  const at = (ms: number, fn: () => void) => {
    t += ms;
    timers.push(setTimeout(fn, t));
  };
  at(0, () => ev("run.started"));
  at(350, () => ev("thinking"));
  at(700, () => ev("tool.call", { id: "tc1", name: tool }));
  at(900, () => ev("tool.result", { id: "tc1" }));
  for (const w of words) {
    at(55, () => {
      sent += w;
      ev("chunk", { content: w });
    });
  }
  at(200, () => finish(false));
  runs.set(sessionKey, {
    runId,
    cancel: () => finish(true),
    dispose: () => {
      for (const x of timers) clearTimeout(x);
    },
  });
  return runId;
}

export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = {
  "sessions.list": () => ({
    sessions: [
      ...useDemoRooms.getState().rooms.map((r) => ({ key: r.sessionKey, agentId: r.agentId, label: `# ${r.name}` })),
      ...DEMO_PEERS.filter((p) => p.sessionKey).map((p) => ({ key: p.sessionKey, agentId: p.agentId, label: p.name })),
    ],
  }),
  "chat.history": (params) => {
    const { sessionKey } = requireTarget(params);
    return { messages: [...historyFor(sessionKey)] };
  },
  "chat.session.status": (params) => {
    const { sessionKey } = requireTarget(params);
    const run = runs.get(sessionKey);
    return run ? { status: "running", runId: run.runId } : { status: "idle" };
  },
  "chat.send": async (params, emit) => {
    const { agentId, sessionKey } = requireTarget(params);
    const message = (params as Record<string, unknown>).message;
    if (typeof message !== "string" || !message.trim()) throw new RpcError({ code: "INVALID_PARAMS", message: "message is required" });
    if (runs.has(sessionKey))
      throw new RpcError({ code: "BUSY", message: "The agent is still answering in this conversation", retryable: true });
    // A short delay keeps the "Sending…" state visible in the demo.
    await new Promise((r) => setTimeout(r, 450));
    historyFor(sessionKey).push({
      id: `u-${Date.now()}`,
      role: "user",
      content: message,
      timestamp: Date.now(),
      author: { name: DEMO_ME.name, kind: "me", id: DEMO_ME.id },
    });
    return { runId: stream(agentId, sessionKey, message, emit), status: "started" };
  },
  "chat.abort": (params) => {
    const { sessionKey } = requireTarget(params);
    const run = runs.get(sessionKey);
    run?.cancel();
    return { aborted: !!run };
  },
};
