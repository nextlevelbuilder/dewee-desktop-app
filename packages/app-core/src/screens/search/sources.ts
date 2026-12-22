import { useMemo } from "react";
import { useDemoRooms } from "../../features/conversation/demo-store";
import { useNewConversationLink } from "../../features/conversation/new-conversation-link";
import { useConversationSamples } from "../../features/conversation/samples";
import type { Author } from "../../features/conversation/types";
import { useAgents } from "../../features/conversation/use-directory";
import { RAIL } from "../../routes";
import { useT } from "../../runtime";
import { shellMessages } from "../../shell/messages";
import { type DockApp, useDock } from "../../shell/mini-app-dock";
import { findMatch, snippet } from "./match";
import { searchMessages } from "./messages";

export type Scope = "all" | "messages" | "tasks" | "knowledge" | "files" | "people" | "apps" | "commands";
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
}

/**
 * Builds typed, grouped results from this client's own sources. Demo builds search labelled sample
 * data; agents come from `agents.list` unless the workspace search answers for them (`server`), and
 * mini-apps and commands from this client's own dock and navigation. Workspace content found by the
 * server is not built here (see `use-workspace-search`); nothing here grants access.
 */
export function useSearchResults(query: string, scope: Scope, server = false): SearchResult[] {
  const t = useT(searchMessages);
  const ts = useT(shellMessages);
  const newLink = useNewConversationLink();
  const { samples } = useConversationSamples();
  const agents = useAgents().data;
  const apps = useDock((s) => s.apps);
  const rooms = useDemoRooms((s) => s.rooms);

  const all = useMemo<SearchResult[]>(() => {
    const out: SearchResult[] = [];
    if (samples) {
      const { DEMO_PAGES, DEMO_PEERS, DEMO_PEOPLE, DEMO_TASKS, DEMO_THREADS, humanDmSeed, seedHistories } = samples;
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
        // A thread opens beside the DM it started in.
        const owner = DEMO_PEERS.find((p) => humanDmSeed(p.id).some((m) => m.thread?.id === th.id));
        if (!owner) continue;
        for (const m of th.replies) {
          if (m.text)
            out.push({
              id: `r-${th.id}-${m.id}`,
              group: "messages",
              text: m.text,
              meta: th.title,
              href: `/dm/${owner.id}?thread=${encodeURIComponent(th.id)}`,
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
      // The workspace search lists the agents this person may chat with; a second list would repeat them.
      if (!server)
        out.push({
          id: `a-${a.id}`,
          group: "people",
          text: a.name,
          meta: t("agent"),
          href: `/agents/${encodeURIComponent(a.id)}`,
          author: { kind: "agent", name: a.name },
        });
      // Ask where the agent already works: its DM, else a room it answers in, else its profile.
      // No slash shortcut is shown: there is no command manifest entry for one.
      const dm = samples?.DEMO_PEERS.find((p) => p.agentId === a.id);
      const room = samples ? rooms.find((r) => r.agentId === a.id) : undefined;
      const href = dm ? `/dm/${dm.id}` : room ? `/chat/${encodeURIComponent(room.id)}` : `/agents/${encodeURIComponent(a.id)}`;
      out.push({ id: `c-ask-${a.id}`, group: "commands", text: t("askAgent", { agent: a.name }), href });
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
    out.push(
      newLink.room
        ? { id: "c-new-room", group: "commands", text: t("newRoom"), href: newLink.to }
        : { id: "c-new-conversation", group: "commands", text: t("newConversation"), href: newLink.to },
    );
    for (const r of [...RAIL, { to: "/settings", label: "settings" as const }]) {
      out.push({ id: `c-go-${r.label}`, group: "commands", text: ts("goTo", { page: ts(r.label) }), href: r.to });
    }
    return out;
  }, [samples, agents, apps, rooms, t, ts, server, newLink.room, newLink.to]);

  return useMemo(() => {
    const q = query.trim();
    const inScope = all.filter((r) => scope === "all" || r.group === scope);
    if (!q) return inScope.filter((r) => r.group === "commands");
    return inScope
      .filter((r) => findMatch(r.text, q) >= 0)
      .map((r) => (r.group === "messages" ? { ...r, text: snippet(r.text, q) } : r))
      .slice(0, 60);
  }, [all, query, scope]);
}
