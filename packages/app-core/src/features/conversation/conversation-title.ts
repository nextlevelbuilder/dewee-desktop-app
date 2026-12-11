import type { Locale } from "@dewee/core";
import { formatWhen } from "../work/format";

/** The parts a conversation's shown name is chosen from. */
export interface TitleSource {
  /** The Gateway's name for it (generated from the first exchange, or set by the person). */
  title?: string;
  /** The agent it is with, already resolved to a display name. */
  agentName?: string;
  updatedAt?: number;
}

export interface TitleCopy {
  /** "{agent} · {when}", with both filled in. */
  withAgent: (agent: string, when: string) => string;
  /** The agent alone, when the conversation has no time. */
  agentOnly: (agent: string) => string;
  /** Nothing known yet: a conversation just started. */
  fresh: string;
}

/**
 * The name a conversation is shown under in the list, header and composer. The Gateway owns
 * titles: its title always wins, a rename included. Until it has one, the conversation is
 * named by its agent and when it was last active, so rows stay distinguishable and no row
 * reads "Untitled". Raw keys are never shown.
 */
export function conversationTitle(s: TitleSource, copy: TitleCopy, locale: Locale, now: Date = new Date()): string {
  const title = s.title?.replace(/\s+/g, " ").trim();
  if (title) return title;
  const agent = s.agentName?.trim();
  if (agent && s.updatedAt !== undefined && Number.isFinite(s.updatedAt)) {
    return copy.withAgent(agent, formatWhen(new Date(s.updatedAt), locale, now));
  }
  if (agent) return copy.agentOnly(agent);
  return copy.fresh;
}
