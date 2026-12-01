import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { parseAgents, parseSessions } from "./parse";

/** Agents the signed-in user can talk to (`agents.list`), parsed at the boundary. */
export function useAgents() {
  const { transport } = useRuntime();
  return useQuery({
    queryKey: ["conversation", "agents.list"],
    queryFn: async () => parseAgents(await transport.request("agents.list")),
    staleTime: 60_000,
  });
}

/** The user's agent conversations (`sessions.list`). */
export function useSessions(enabled = true) {
  const { transport } = useRuntime();
  return useQuery({
    queryKey: ["conversation", "sessions.list"],
    queryFn: async () => parseSessions(await transport.request("sessions.list")),
    enabled,
  });
}
