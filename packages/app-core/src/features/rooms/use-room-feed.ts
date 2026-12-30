import { RpcError, roomRequest } from "@dewee/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { readFailure } from "../../shared/read-failure";
import { useConversationScope } from "../conversation/scope";
import { type Feed, PolicyChanged, readFeed } from "./feed";
import { confirmed, roomErrorCode } from "./wire";

interface State {
  feed?: Feed;
  error?: unknown;
  paging?: boolean;
  offline?: boolean;
  canReopen?: boolean;
}
type Action = "sync" | "older" | "reset" | "seen";
export const roomKeys = (scope: string) => ["rooms", scope] as const;

/** One reader per open room. There is no persisted history or unscoped message cache. */
export function useRoomFeed(id: string) {
  const { transport } = useRuntime();
  const scope = useConversationScope();
  const qc = useQueryClient();
  const [state, set] = useState<State>({});
  const trigger = useRef<(action: Action) => void>(() => {});
  const request = useCallback((action: Action = "sync") => trigger.current(action), []);

  useEffect(() => {
    let closed = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: AbortController | undefined;
    let feed: Feed | undefined;
    let lastRead = 0;
    let seen = 0;
    let paging = false;
    let again = false;
    let retryAt = 0;
    let failures = 0;
    let halted = false;
    const refreshList = () => void qc.invalidateQueries({ queryKey: [...roomKeys(scope), "list"] });
    const active = () => transport.state() === "connected" && document.visibilityState !== "hidden";
    const purge = () => {
      feed = undefined;
      paging = false;
      seen = lastRead = 0;
      set({});
      refreshList();
    };
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (!closed && !halted && active()) timer = setTimeout(run, Math.max(delay, retryAt - Date.now()));
    };
    async function run() {
      if (closed || halted || pending || !active()) return;
      if (retryAt > Date.now()) return schedule(0);
      pending = true;
      again = false;
      const more = paging;
      paging = false;
      let delay = 3000;
      const controller = new AbortController();
      reader = controller;
      const { signal } = controller;
      try {
        if (feed && seen > lastRead && !more) {
          const seq = seen;
          const result = await roomRequest(transport, "read", { room_id: id, public_seq: seq }, { background: true });
          if (signal.aborted) return;
          confirmed(result);
          lastRead = seq;
          refreshList();
          again = true;
        } else {
          const page = await readFeed(transport, id, signal, feed, more);
          if (signal.aborted) return;
          if (feed && page.changed) void qc.invalidateQueries({ queryKey: roomKeys(scope) });
          feed = page.feed;
          lastRead = Math.max(lastRead, feed.room.read);
          set({ feed });
          if (page.more || more) again = true;
        }
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        failures++;
        // A failed read receipt must not prevent the next access check or message sync.
        seen = lastRead;
        const code = roomErrorCode(error);
        const expired = code === "cursor_expired";
        if ((expired && feed) || (error instanceof PolicyChanged && failures < 3)) {
          purge();
          again = true;
          return;
        }
        const failure = readFailure(error, transport.state());
        if (
          !failure.retryable ||
          ["signed-out", "denied", "not-member", "not-found"].includes(failure.kind) ||
          ["forbidden", "not_found", "client_unavailable", "scope_required", "membership_suspended", "workspace_inactive"].includes(
            code ?? "",
          )
        ) {
          purge();
          halted = true;
          // Room membership can return. Wait for an explicit reopen, never poll a denial.
          const canReopen =
            failure.kind !== "signed-out" &&
            failure.kind !== "not-member" &&
            (code === "not_found" || code === "forbidden" || code === "permission_denied");
          set({ error, canReopen });
          return;
        }
        delay = Math.min(30000, 2000 * 2 ** Math.min(4, failures));
        retryAt = Date.now() + (failure.retryAfterMs ?? 0);
        set({ feed, error });
      } finally {
        pending = false;
        schedule(again || paging ? 0 : delay);
      }
    }
    trigger.current = (action) => {
      if (closed) return;
      if (action === "reset") {
        reader?.abort();
        purge();
        if (halted) {
          failures = 0;
          retryAt = 0;
          halted = false;
        }
      }
      if (action === "older" && feed?.older) {
        paging = true;
        set({ feed, paging: true });
      }
      if (action === "seen") {
        if (!feed || !active() || feed.latest <= Math.max(seen, lastRead)) return;
        seen = feed.latest;
      }
      if (pending) again = true;
      else schedule(0);
    };
    const resume = () => {
      if (transport.state() === "signed-out") {
        reader?.abort();
        purge();
        halted = true;
        set({ error: new RpcError({ code: "UNAUTHORIZED", message: "" }) });
      } else if (transport.state() !== "connected") set((prev) => ({ ...prev, offline: true }));
      else if (active()) trigger.current("sync");
    };
    const off = transport.onState(resume);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    resume();
    return () => {
      closed = true;
      reader?.abort();
      clearTimeout(timer);
      off();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
    };
  }, [id, qc, scope, transport]);
  return { ...state, request };
}
