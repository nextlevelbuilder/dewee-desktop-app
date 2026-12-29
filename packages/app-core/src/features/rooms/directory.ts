import { roomRequest } from "@dewee/core";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { convMessages } from "../conversation/messages";
import { useConversationScope } from "../conversation/scope";
import { collab } from "./messages";
import { roomKeys } from "./use-room-feed";
import { type Directory, directory, type Room, roomsPage } from "./wire";

export function useRoomDirectory(enabled = true) {
  const { transport } = useRuntime();
  const queryKey = [...roomKeys(useConversationScope()), "directory"];
  const query = useQuery({
    queryKey,
    enabled,
    gcTime: 0,
    staleTime: 30000,
    refetchInterval: 60000,
    refetchOnWindowFocus: true,
    queryFn: async (ctx) => directory(await roomRequest(transport, "directory", {}, readRequest(ctx))),
    ...useReadRetry(queryKey),
  });
  return { ...query, data: enabled && query.isSuccess ? query.data : undefined };
}

export function useRoomTitle() {
  const t = useT(collab);
  const tc = useT(convMessages);
  return (room: Room, people?: Directory) =>
    room.kind === "room" ? room.name : room.peer ? (people?.people.get(room.peer) ?? tc("unknownMember")) : t("direct");
}

export function useRoomIndex() {
  const { transport, demo } = useRuntime();
  const live = useAvailability("rooms") === "live" && !demo;
  const direct = useAvailability("direct-messages") === "live" && !demo;
  const directory = useRoomDirectory(live || direct);
  const titleOf = useRoomTitle();
  const queryKey = [...roomKeys(useConversationScope()), "list"];
  const query = useInfiniteQuery({
    queryKey,
    enabled: live || direct,
    gcTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: (q: { state: { status: string } }) => (q.state.status === "error" ? false : 15000),
    initialPageParam: "",
    queryFn: async (ctx) =>
      roomsPage(await roomRequest(transport, "list", ctx.pageParam ? { cursor: ctx.pageParam } : {}, readRequest(ctx))),
    getNextPageParam: (last: ReturnType<typeof roomsPage>) => last.next,
    ...useReadRetry(queryKey),
  });
  const rooms = new Map<string, Room>();
  if (query.isSuccess)
    for (const page of query.data.pages) {
      if (directory.data && page.self !== directory.data.self) continue;
      for (const room of page.rooms) if (!rooms.has(room.id) && (room.kind === "dm" ? direct : live)) rooms.set(room.id, room);
    }
  const entries = [...rooms.values()].map((room) => ({
    id: room.id,
    dm: room.kind === "dm",
    label: titleOf(room, directory.data),
    href: `/${room.kind === "dm" ? "dm" : "rooms"}/${room.id}`,
    unread: Math.max(0, room.latest - room.read),
  }));
  return { entries, query, queryKey, live, direct };
}
