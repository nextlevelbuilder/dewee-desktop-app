import { type ComputerPolicy, type ComputerPolicyChange, parseComputerPolicy } from "@dewee/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { UnreadableReplyError } from "../../shared/read-failure";
import { readRequest, useReadRetry } from "../../shared/read-retry";

class PolicyReplyError extends UnreadableReplyError {
  constructor() {
    super("unreadable computer policy");
    this.name = "PolicyReplyError";
  }
}

function policyOf(raw: unknown): ComputerPolicy {
  const policy = parseComputerPolicy(raw);
  if (!policy) throw new PolicyReplyError();
  return policy;
}

/** The workspace policy as the server has it, keyed by connection, workspace and person. */
export function usePolicy(workspaceId: string, principalId: string) {
  const { transport } = useRuntime();
  const queryKey = ["computer.policy.get", transport.kind, workspaceId, principalId] as const;
  const query = useQuery({
    queryKey,
    queryFn: async (ctx) => policyOf(await transport.request("computer.policy.get", undefined, readRequest(ctx))),
    networkMode: "always",
    refetchOnReconnect: true,
    ...useReadRetry(queryKey),
  });
  return { ...query, queryKey };
}

/**
 * Saves a change. It is sent once: a save ends every live grant, so it is never repeated without
 * the person, and the server's answer becomes what the screen shows.
 */
export function useSavePolicy(queryKey: readonly unknown[]) {
  const { transport } = useRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    retry: false,
    // Send now or fail now: a paused save would be replayed on reconnect without the person.
    networkMode: "always",
    mutationFn: async (change: ComputerPolicyChange) => policyOf(await transport.request("computer.policy.set", { change })),
    onSuccess: async (policy) => {
      // A read started before the save must not put the old rules back.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, policy);
    },
  });
}
