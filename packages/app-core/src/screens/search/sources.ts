import { useMemo } from "react";
import { DEMO_PEERS, DEMO_PEOPLE, DEMO_THREADS, humanDmSeed, seedHistories, useDemoRooms } from "../../features/conversation/demo-data";
import type { Author } from "../../features/conversation/types";
import { useAgents } from "../../features/conversation/use-directory";
import { RAIL } from "../../routes";
import { useRuntime, useT } from "../../runtime";
import { shellMessages } from "../../shell/messages";
import { type DockApp, useDock } from "../../shell/mini-app-dock";
import { findMatch, snippet } from "./match";
import { searchMessages } from "./messages";

export type Scope = "all" | "messages" | "tasks" | "files" | "people" | "apps" | "commands";
export type Group = "tasks" | "messages" | "people" | "apps" | "commands";
export const GROUPS: Group[] = ["tasks", "messages", "people", "apps", "commands"];

export interface SearchResult {
  id: string;
  group: Group;
  /** Text shown and highlighted. */
  text: string;
  meta?: string;
  href: string;
  /** Ctrl/⌘+Enter target: opens a mini-app in the room side panel. */
  panelHref?: string;
  status?: "running" | "accepted";
  trust?: "official" | "community";
  author?: Author;
  app?: DockApp;
  kbd?: string;
}

/** Sample tasks and mini-app pages for the demo bookstore (no search RPC method yet). */
const DEMO_TASKS = [
  { id: "T-142", title: "Báo giá nhập thêm · 500 cuốn", status: "running" as const },
  { id: "T-128", title: "Báo giá combo Tết cho đại lý", status: "accepted" as const },
];
const DEMO_PAGES = [{ appId: "agentwiki", page: "Mẫu báo giá NXB" }];

/**
 * Builds typed, grouped results. Demo builds search labelled sample data; agents come
 * from `agents.list`, and commands from this client's own navigation. The server will
 * own ACL filtering once a search method exists; nothing here grants access.
 */
export function useSearchResults(query: string, scope: Scope): SearchResult[] {
  const t = useT(searchMessages);
  const ts = useT(shellMessages);
  const { demo } = useRuntime();
  const agents = useAgents().data;
  const apps = useDock((s) => s.apps);
  const rooms = useDemoRooms((s) => s.rooms);

  const all = useMemo<SearchResult[]>(() => {
    const out: SearchResult[] = [];
    if (demo) {
      for (const task of DEMO_TASKS)
        out.push({ id: `t-${task.id}`, group: "tasks", text: task.title, href: `/tasks/${task.id}`, status: task.status });
      const histories = seedHistories();
      for (const room of rooms) {
        for (const m of histories[room.sessionKey] ?? []) {
          if (m.text)
            out.push({
              id: `m-${room.id}-${m.id}`,
              group: "messages",
              text: m.text,
              meta: `# ${room.name}`,
              href: `/chat/${encodeURIComponent(room.id)}`,
              author: m.author,
            });
        }
      }
      for (const peer of DEMO_PEERS) {
        const msgs = peer.sessionKey ? (histories[peer.sessionKey] ?? []) : humanDmSeed(peer.id);
        for (const m of msgs)
          out.push({
            id: `d-${peer.id}-${m.id}`,
            group: "messages",
            text: m.text,
            meta: peer.name,
            href: `/dm/${peer.id}`,
            author: m.author,
          });
      }
      for (const th of Object.values(DEMO_THREADS)) {
        for (const m of th.replies) {
          if (m.text)
            out.push({
              id: `r-${th.id}-${m.id}`,
              group: "messages",
              text: m.text,
              meta: th.title,
              href: `/dm/mai?thread=${th.id}`,
              author: m.author,
            });
        }
      }
      for (const name of DEMO_PEOPLE) {
        const peer = DEMO_PEERS.find((p) => p.name === name);
        out.push({
          id: `p-${name}`,
          group: "people",
          text: name,
          href: peer ? `/dm/${peer.id}` : "/members",
          author: { kind: "person", name },
        });
      }
      for (const page of DEMO_PAGES) {
        const app = apps.find((a) => a.id === page.appId);
        if (app)
          out.push({ id: `pg-${page.page}`, group: "apps", text: `${app.name} · ${page.page}`, href: app.href, trust: app.trust, app });
      }
    }
    for (const a of agents ?? []) {
      out.push({
        id: `a-${a.id}`,
        group: "people",
        text: a.name,
        meta: t("agent"),
        href: `/agents/${encodeURIComponent(a.id)}`,
        author: { kind: "agent", name: a.name },
      });
      const slug = a.name.toLowerCase().split(" ")[0] ?? a.id;
      // Ask where the agent already works: its DM, else a room it answers in, else its profile.
      const dm = demo ? DEMO_PEERS.find((p) => p.agentId === a.id) : undefined;
      const room = demo ? rooms.find((r) => r.agentId === a.id) : undefined;
      const href = dm ? `/dm/${dm.id}` : room ? `/chat/${encodeURIComponent(room.id)}` : `/agents/${encodeURIComponent(a.id)}`;
      out.push({ id: `c-ask-${a.id}`, group: "commands", text: t("askAgent", { agent: a.name }), href, kbd: `/${slug}` });
    }
    for (const app of apps) {
      out.push({
        id: `app-${app.id}`,
        group: "apps",
        text: app.name,
        href: app.href,
        panelHref: `/chat?app=${encodeURIComponent(app.id)}`,
        trust: app.trust,
        app,
      });
    }
    out.push({ id: "c-new-room", group: "commands", text: t("newRoom"), href: "/rooms/new" });
    for (const r of [...RAIL, { to: "/settings", label: "settings" as const }]) {
      out.push({ id: `c-go-${r.label}`, group: "commands", text: ts("goTo", { page: ts(r.label) }), href: r.to });
    }
    return out;
  }, [demo, agents, apps, rooms, t, ts]);

  return useMemo(() => {
    const q = query.trim();
    const inScope = all.filter((r) => scope === "all" || r.group === scope);
    if (!q) return inScope.filter((r) => r.group === "commands");
    return inScope
      .filter((r) => findMatch(r.text, q) >= 0 || (r.kbd && findMatch(r.kbd, q) >= 0))
      .map((r) => (r.group === "messages" ? { ...r, text: snippet(r.text, q) } : r))
      .slice(0, 60);
  }, [all, query, scope]);
}
