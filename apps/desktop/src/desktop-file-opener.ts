/**
 * The desktop host's `openAgentFile`: opens a file an agent linked in chat through the native
 * session (`chat.file.open`, the `client_chat_file_open` command). The host downloads and saves
 * it, then opens a passive type with the system's viewer or shows anything else in its folder;
 * the page gets only the saved name, which of the two happened, and whether a file shown in its
 * folder lacks the mark of a download.
 */
import type { AgentFileOutcome, AgentFileRequest } from "@dewee/app-core";
import type { Transport } from "@dewee/core";
import type { DesktopFileOpened } from "./desktop-chat";

export function createDesktopFileOpener(transport: Pick<Transport, "request">): (request: AgentFileRequest) => Promise<AgentFileOutcome> {
  return async ({ workspaceId, sessionKey, path }) => {
    const done = await transport.request<DesktopFileOpened>("chat.file.open", { workspaceId, sessionKey, path });
    return { outcome: done.outcome, filename: done.filename, ...(done.unmarked ? { unmarked: true } : {}) };
  };
}
