/**
 * A long conversation in the real message log, with controls a browser script drives
 * (`run.mjs`). For checks only: no part of the app imports it.
 */

import { FindButton, FindProvider } from "@conversation/find-in-conversation";
import { MessageList } from "@conversation/message-list";
import type { ChatMessage } from "@conversation/types";
import { RuntimeProvider } from "@dewee/app-core";
import { createCapabilities, createFixtureTransport, createPreferences } from "@dewee/core";
import { type ComponentProps, StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import "@conversation/conversation.css";

type Run = ComponentProps<typeof MessageList>["run"];

const START = new Date(2026, 0, 5, 9).getTime();
const WORDS = "kho báo giá đơn hàng giao sớm khách cần thêm sách bìa mềm in lại tháng này xin xác nhận giúp em nhé".split(" ");
const authors: ChatMessage["author"][] = [
  { kind: "me", name: "Duy" },
  { kind: "agent", name: "Quote Agent" },
  { kind: "person", name: "Mai" },
];

/** Message `n`, always the same for the same number: 5 to 90 words, some code, some widgets. */
function message(n: number): ChatMessage {
  const k = Math.abs(n * 7919);
  const words = Array.from({ length: 5 + (k % 86) }, (_, i) => WORDS[(k + i * 13) % WORDS.length]).join(" ");
  const code = k % 11 === 0 ? `\n\n\`\`\`ts\nconst stock = ${n};\nconsole.log(stock);\n\`\`\`` : "";
  return {
    id: `m${n}`,
    author: authors[Math.floor(k / 3) % authors.length] as ChatMessage["author"],
    at: START + n * 4 * 60_000,
    text: `No. ${n}: ${words}${code}`,
    ...(k % 17 === 0
      ? {
          widget: {
            kind: "checklist" as const,
            title: `List ${n}`,
            items: [
              { label: `Pack ${n}`, done: false },
              { label: `Send ${n}`, done: false },
            ],
          },
        }
      : {}),
  };
}

const params = new URLSearchParams(location.search);
const FIRST = 100_000;
let state = {
  messages: Array.from({ length: Number(params.get("count") ?? 10_000) }, (_, i) => message(FIRST + i)),
  run: null as Run,
};
const listeners = new Set<() => void>();
const set = (next: Partial<typeof state>) => {
  state = { ...state, ...next };
  for (const l of listeners) l();
};
const numberOf = (m: ChatMessage | undefined) => Number(m?.id.slice(1) ?? FIRST);

const controls = {
  prepend: (n: number) => {
    const first = numberOf(state.messages[0]);
    set({ messages: [...Array.from({ length: n }, (_, i) => message(first - n + i)), ...state.messages] });
  },
  append: (n: number) => {
    const last = numberOf(state.messages.at(-1));
    set({ messages: [...state.messages, ...Array.from({ length: n }, (_, i) => message(last + 1 + i))] });
  },
  /** The running answer's text so far; null ends it. */
  stream: (text: string | null) =>
    set({
      // The app hands over a new array with every chunk.
      messages: [...state.messages],
      run: text === null ? null : { runId: "r1", status: "running", text, tools: [], thinking: false },
    }),
  /** What a reconnect does: every message read again, as new objects with the same ids. */
  reload: () => set({ messages: state.messages.map((m) => ({ ...m })) }),
  remove: (id: string) => set({ messages: state.messages.filter((m) => m.id !== id) }),
};
declare global {
  interface Window {
    longConversation: typeof controls;
  }
}
window.longConversation = controls;

const memory = new Map<string, string>();
const runtime = {
  platform: "web" as const,
  demo: false,
  transport: createFixtureTransport({}),
  capabilities: createCapabilities({ chat: "live" }),
  preferences: createPreferences(
    { get: (k) => memory.get(k) ?? null, set: (k, v) => void memory.set(k, v) },
    params.get("lang") === "vi" ? "vi" : "en",
  ),
  openExternal: () => {},
};
const handlers = {};
const none = () => {};

function Page() {
  const { messages, run } = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <FindProvider available>
        <div className="row" style={{ padding: 8 }}>
          <FindButton />
        </div>
        <MessageList
          label="Conversation"
          messages={messages}
          run={run}
          agentName="Quote Agent"
          // A new array every time, as the room screen passes.
          names={["Quote Agent", "Mai", "Duy"]}
          handlers={handlers}
          onRetryRun={none}
          onDismissRun={none}
        />
      </FindProvider>
      <input aria-label="Composer" />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <RuntimeProvider runtime={runtime}>
      <Page />
    </RuntimeProvider>
  </StrictMode>,
);
