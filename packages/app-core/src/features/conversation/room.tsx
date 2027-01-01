import { isRunId, type MediaRef } from "@dewee/core";
import { StateNotice } from "@dewee/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router";
import { useRuntime, useT } from "../../runtime";
import { focusedControl } from "../../shared/focused-control";
import { useRetryInPlace } from "../../shared/retry-action";
import { useDock } from "../../shell/mini-app-dock";
import { useSession } from "../../shell/session";
import { safeAppId } from "../apps/panel/panel-link";
import { isRunActive } from "./chat-reducer";
import { ConversationView, PinStrip } from "./conversation-view";
import { useDemoPins, useDemoRooms } from "./demo-store";
import { useInspectorShortcut } from "./inspector";
import { LeaveGuard } from "./leave-guard";
import { convMessages, roomMessages } from "./messages";
import { MiniAppPanel, markPanelOpener } from "./mini-app-panel";
import { RoomHeader } from "./room-header";
import { type ConversationEntry, ListFailure, RoomSidebar } from "./room-sidebar";
import { RunStepsPanel, useRunStepsOffered } from "./run-steps-panel";
import { useConversationSamples } from "./samples";
import { useConversationScope } from "./scope";
import { startedConversation } from "./started-conversation";
import { COMPACT_QUERY, mentionedAgent, SamplesNotice, useMediaQuery } from "./ui-helpers";
import { type ChatTarget, useChatSession } from "./use-chat-session";
import { useAgents, useSessions } from "./use-directory";

/** How long after a conversation started here the list is read again to show it. */
const STARTED_RELIST_MS = 3_000;

/** Pages past the first read to find a linked conversation before the person is asked. */
const SEEK_PAGES = 4;

/**
 * Team room (design board 04) and its narrow-window layout (board 31). Demo builds show
 * the sample rooms; live builds list the user's agent conversations from `sessions.list`.
 * `?app=<id>` opens a dock mini-app in the side panel, or as a sheet on narrow windows.
 */
export function ChatRoom({ forceCompact, roomId: fixedRoomId }: { forceCompact?: boolean; roomId?: string }) {
  const t = useT(roomMessages);
  const tc = useT(convMessages);
  const { demo } = useRuntime();
  const params = useParams();
  const [search, setSearch] = useSearchParams();
  const narrow = useMediaQuery(COMPACT_QUERY);
  const compact = !!forceCompact || narrow;
  const me = useSession((s) => s.user);
  const dockApps = useDock((s) => s.apps);
  const pins = useDemoPins((s) => s.pins);
  const rooms = useDemoRooms((s) => s.rooms);
  const { samples, status: samplesStatus } = useConversationSamples();
  const agentsQ = useAgents();
  const sessionsQ = useSessions(!demo);
  const scope = useConversationScope();
  const agentsShown = useRetryInPlace(agentsQ);
  const sessionsShown = useRetryInPlace(sessionsQ);
  const agents = agentsQ.data ?? [];
  const nameOf = useMemo(() => Object.fromEntries(agents.map((a) => [a.id, a.name])), [agents]);

  const entries: ConversationEntry[] = demo
    ? rooms.map((r) => ({
        id: r.id,
        label: `# ${r.name}`,
        href: r.href ?? `/chat/${encodeURIComponent(r.id)}`,
        unread: r.unread,
        hasTask: r.hasTask,
        shared: r.shared,
      }))
    : (sessionsQ.data ?? []).map((s) => ({ id: s.key, label: s.title, href: `/chat/${encodeURIComponent(s.key)}` }));
  const selectedId = fixedRoomId ?? params.roomId;
  const room = demo ? rooms.find((r) => r.id === selectedId) : undefined;
  const listed = demo ? undefined : sessionsQ.data?.find((s) => s.key === selectedId);
  // A conversation this page just started opens at once, before the list has caught up with it.
  const location = useLocation();
  const started = demo || listed ? null : startedConversation(location.state, selectedId);
  const session = listed ?? (started ? { key: started.sessionKey, agentId: started.agentId, title: tc("titleNew") } : undefined);
  const queryClient = useQueryClient();
  const startedKey = started?.sessionKey;
  useEffect(() => {
    if (!startedKey) return;
    // The server lists it once its first turn is stored: read the list again shortly after.
    const timer = setTimeout(
      () => void queryClient.invalidateQueries({ queryKey: ["conversation", scope, "sessions.list"] }),
      STARTED_RELIST_MS,
    );
    return () => clearTimeout(timer);
  }, [startedKey, queryClient, scope]);
  // A conversation opened by link (or kept across a reload) may be on a later page of the
  // list: read on, one page at a time, for a few pages; past that the person decides ("Keep
  // looking"). A conversation left open across an account or workspace switch is not looked
  // for in the new list at all: it belongs to the one before.
  const more = demo ? undefined : sessionsQ.more;
  // Set while rendering, not in an effect, so a switch never lets one more page be read first.
  const [seek, setSeek] = useState({ id: selectedId, scope, pages: SEEK_PAGES });
  let seekPages = seek.pages;
  if (seek.id !== selectedId || seek.scope !== scope) {
    seekPages = seek.id !== selectedId ? SEEK_PAGES : 0;
    setSeek({ id: selectedId, scope, pages: seekPages });
  }
  const unlisted = !demo && !!selectedId && !session;
  const seeking = unlisted && sessionsQ.status === "success" && !!more && !more.failed && seekPages > 0;
  useEffect(() => {
    if (!seeking || !more || more.loading) return;
    setSeek((s) => ({ ...s, pages: s.pages - 1 }));
    void more.load();
  }, [seeking, more]);
  // Never fall back to another agent: a conversation without its agent stays unopened.
  const agentId = room?.agentId ?? session?.agentId;
  const sessionKey = room?.sessionKey ?? session?.key;
  const target: ChatTarget | null =
    agentId && sessionKey
      ? {
          agentId,
          sessionKey,
          agentName: nameOf[agentId] ?? room?.agentName ?? tc("agentFallback"),
          agentNames: nameOf,
          // Live sessions come from the caller's own `sessions.list`.
          ownSession: !!session,
          // @mention routing is a demo-room behaviour until the server advertises room routing.
          routing: !!room,
        }
      : null;
  const chat = useChatSession(target);
  // Every view of this screen asks before leaving messages this device cannot keep.
  const guard = <LeaveGuard count={chat.unkept} onDiscard={chat.discardUnkept} />;

  // The steps of one agent reply, open beside the conversation. They belong to the conversation
  // and the account they were opened in: a switch to another conversation, account or
  // workspace closes them, so coming back does not bring them back either. This screen stays
  // mounted across those switches, so they are closed here, while rendering, before anything
  // of the new conversation shows beside them.
  const stepsOffered = useRunStepsOffered();
  const [stepsFor, setStepsFor] = useState<{ runId: string; roomId?: string; sessionKey: string; scope: string } | null>(null);
  if (stepsFor && (stepsFor.roomId !== selectedId || stepsFor.scope !== scope)) setStepsFor(null);
  const appId = safeAppId(search.get("app"));
  // One side panel at a time: an app that opens by any route (a link, Back or Forward) closes
  // the steps for good, so closing the app does not bring them back.
  const [appSeen, setAppSeen] = useState(appId);
  if (appSeen !== appId) {
    setAppSeen(appId);
    if (appId) setStepsFor(null);
  }
  // Steps already open stay open if the work group goes off meanwhile, and say so.
  const stepsRunId = stepsFor && stepsFor.sessionKey === target?.sessionKey && stepsFor.scope === scope ? stepsFor.runId : null;
  const closeSteps = useCallback(() => setStepsFor(null), []);

  const openApp = useCallback(
    (id: string) => {
      // Called from the click that opens the panel: focus returns to that control on close.
      markPanelOpener(id);
      // One side panel at a time: an app takes the place of an open reply's steps.
      setStepsFor(null);
      setSearch((p) => {
        p.set("app", id);
        return p;
      });
    },
    [setSearch],
  );
  const sessionKeyOpen = target?.sessionKey;
  const stepsOpener = useRef<HTMLElement | null>(null);
  const openSteps = useCallback(
    (runId: string, opener?: HTMLElement) => {
      if (!sessionKeyOpen) return;
      stepsOpener.current = opener ?? null;
      setStepsFor({ runId, roomId: selectedId, sessionKey: sessionKeyOpen, scope });
      // One side panel at a time: the steps take the place of an open app.
      if (appId)
        setSearch((p) => {
          p.delete("app");
          return p;
        });
    },
    [sessionKeyOpen, selectedId, scope, appId, setSearch],
  );
  const closeApp = useCallback(
    () =>
      setSearch((p) => {
        p.delete("app");
        return p;
      }),
    [setSearch],
  );
  // The panel key closes what is open beside the conversation, or shows the newest reply's steps.
  useInspectorShortcut(() => {
    if (appId) return closeApp();
    if (stepsRunId) return closeSteps();
    const last = chat.messages.findLast((m) => m.author.kind === "agent" && isRunId(m.runId));
    if (stepsOffered && last?.runId) openSteps(last.runId, focusedControl() ?? undefined);
  });
  useEffect(() => {
    useDock.getState().setActive(appId);
    return () => useDock.getState().setActive(null);
  }, [appId]);

  // Demo rooms exist only once the sample bundle has loaded; never report them missing before.
  if (demo && samplesStatus !== "ready") {
    return (
      <div className="cv-room">
        {guard}
        <SamplesNotice status={samplesStatus === "pending" ? "pending" : "error"} />
      </div>
    );
  }

  // A failed list stays explained, with its Try again in place, while that retry runs.
  const listStatus = demo ? "success" : sessionsShown.failed ? "error" : sessionsQ.status;
  const sidebar = (alone?: boolean) => (
    <RoomSidebar
      title={demo ? t("rooms") : t("conversations")}
      entries={entries}
      status={listStatus}
      error={sessionsShown.error}
      onRetry={sessionsShown.retry}
      busy={sessionsShown.busy}
      agents={agents}
      agentsStatus={agentsShown.failed ? "error" : agentsQ.status}
      agentsError={agentsShown.error}
      onRetryAgents={agentsShown.retry}
      agentsBusy={agentsShown.busy}
      more={more}
      workingAgent={isRunActive(chat.run) ? chat.run?.agentName : undefined}
      alone={alone}
    />
  );

  // Wide windows open the first conversation; narrow windows show the list first.
  if (!selectedId) {
    const first = entries[0];
    if (!compact && first) {
      return (
        <>
          {guard}
          <Navigate replace to={`/chat/${encodeURIComponent(first.id)}${appId ? `?app=${appId}` : ""}`} />
        </>
      );
    }
    return (
      <div className="cv-room">
        {guard}
        {sidebar(true)}
        {!compact && listStatus === "success" && (
          <div className="cv-main" style={{ padding: 28 }}>
            <StateNotice title={t("noSessions")} body={t("noSessionsBody")} />
          </div>
        )}
      </div>
    );
  }

  // While the list is read, or a page of it failed, the pane says so before saying it is missing.
  const finding = unlisted && (listStatus === "pending" || seeking);
  const findFailed = unlisted && !!more?.failed;
  const missing = listStatus === "success" && !room && !session;
  const title = room ? `# ${room.name}` : (session?.title ?? "");
  const names = [...agents.map((a) => a.name), ...(samples?.DEMO_PEOPLE ?? []), me?.name ?? ""];
  const taskCount = chat.messages.filter((m) => m.widget?.kind === "task").length;
  const model = {
    ...chat,
    send: (text: string, _to?: string, media?: MediaRef[]) => chat.send(text, room ? mentionedAgent(text, agents)?.id : undefined, media),
  };

  return (
    <div className={(appId || stepsRunId) && !compact ? "cv-room has-panel" : "cv-room"}>
      {guard}
      {!compact && sidebar()}
      {missing || !target ? (
        <div className="cv-main" style={{ padding: 28 }}>
          {finding ? (
            <div role="status" aria-busy="true">
              <StateNotice title={t("finding")} body={t("findingBody")} />
            </div>
          ) : findFailed && more ? (
            <ListFailure error={more.error} generic={t("moreError")} onRetry={() => void more.load()} busy={more.loading} />
          ) : missing ? (
            <StateNotice
              title={t("roomNotFound")}
              body={t("roomNotFoundBody")}
              action={
                <span className="row wrap" style={{ gap: 8 }}>
                  {more && (
                    <button type="button" className="btn" onClick={() => setSeek((s) => ({ ...s, pages: SEEK_PAGES }))}>
                      {t("keepLooking")}
                    </button>
                  )}
                  <Link className="btn" to="/chat">
                    {t("yourRooms")}
                  </Link>
                </span>
              }
            />
          ) : (
            <StateNotice title={t("pickTitle")} body={t("pickBody")} />
          )}
        </div>
      ) : (
        <ConversationView
          key={target.sessionKey}
          label={title}
          model={model}
          header={
            <RoomHeader
              liveTarget={
                listed && sessionsQ.isSuccess && chat.historyStatus === "success" && chat.ownSessionKey === listed.key ? target : undefined
              }
              title={title}
              room={room}
              taskCount={taskCount}
              compact={compact}
              onOpenApps={dockApps.length ? () => openApp(appId ?? dockApps[0]!.id) : undefined}
            />
          }
          pins={demo ? <PinStrip pins={compact ? pins.filter((p) => p.live) : pins} onOpenApp={openApp} /> : undefined}
          agentName={target.agentName}
          names={names}
          agents={room ? agents.map((a) => ({ id: a.id, label: a.name })) : undefined}
          referenceAgents={!demo && agentsQ.isSuccess ? agents.map((a) => ({ id: a.id, label: a.name })) : undefined}
          apps={dockApps.map((a) => ({ id: a.id, label: a.name }))}
          onOpenApp={openApp}
          onViewSteps={stepsOffered ? openSteps : undefined}
          draftKey={`room:${target.sessionKey}`}
          placeholder={room ? tc("placeholder", { name: title }) : tc("placeholderDm", { name: title })}
          emptyBody={room ? tc("emptyRoomBody") : tc("emptyAgent", { agent: target.agentName })}
          compact={compact}
        />
      )}
      {appId && <MiniAppPanel appId={appId} onClose={closeApp} variant={compact ? "sheet" : "panel"} />}
      {!appId && stepsRunId && target && (
        // Keyed by its run: another reply's steps take focus and return it to that reply's control.
        <RunStepsPanel
          key={stepsRunId}
          runId={stepsRunId}
          opener={stepsOpener}
          onClose={closeSteps}
          variant={compact ? "sheet" : "panel"}
        />
      )}
    </div>
  );
}
