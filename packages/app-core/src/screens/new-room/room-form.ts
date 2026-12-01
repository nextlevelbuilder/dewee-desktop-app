/** Pure helpers for the New room form; the server stays authoritative for the final check. */

export const ROOM_NAME_MAX = 48;

export type RoomNameError = "nameRequired" | "nameTooLong" | "nameInvalid" | "nameTaken";

/** "  # Tết 2027 " → "tết-2027": lowercase, no leading #, single hyphens between words. */
export function normalizeRoomName(raw: string): string {
  return raw
    .trim()
    .replace(/^#+\s*/, "")
    .toLocaleLowerCase("vi")
    .replace(/\s+/g, "-")
    .replace(/-{2,}/g, "-");
}

/** Letters (any script, incl. Vietnamese), digits, hyphen and underscore. */
const VALID = /^[\p{L}\p{M}\p{N}_-]+$/u;

export function validateRoomName(name: string, existing: string[]): RoomNameError | null {
  if (!name) return "nameRequired";
  if (name.length > ROOM_NAME_MAX) return "nameTooLong";
  if (!VALID.test(name)) return "nameInvalid";
  if (existing.some((n) => n.toLocaleLowerCase("vi") === name)) return "nameTaken";
  return null;
}

export type AgentMode = "mention" | "coordinator" | "off";

/** Only one agent may coordinate a room; choosing a new coordinator demotes the previous one. */
export function setAgentMode(modes: Record<string, AgentMode>, id: string, mode: AgentMode): Record<string, AgentMode> {
  const next: Record<string, AgentMode> = { ...modes, [id]: mode };
  if (mode === "coordinator") {
    for (const k of Object.keys(next)) if (k !== id && next[k] === "coordinator") next[k] = "mention";
  }
  return next;
}

/** The agent that answers by default: the coordinator, else the first agent in the room. */
export function defaultAgent(order: string[], modes: Record<string, AgentMode>): string | undefined {
  return order.find((id) => modes[id] === "coordinator") ?? order.find((id) => (modes[id] ?? "mention") !== "off");
}
