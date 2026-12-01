import { create } from "zustand";
import { onScopeChange } from "./scope";
import type { ChatMessage } from "./types";

/**
 * On-device state for demo-only conversation features (rooms, pins) that have no client
 * RPC method yet. This module holds types and empty stores only: the sample content is
 * seeded by `demo-data.ts`, which only demo builds can load (see `samples.ts`).
 */

export interface DemoRoom {
  id: string;
  name: string;
  sessionKey: string;
  /** Agent that answers when mentioned; others may join via the routing policy. */
  agentId: string;
  /** Display name of that agent, kept with the room so it never shows a raw id. */
  agentName: string;
  people: number;
  agents: number;
  visibility: "private" | "workspace";
  unread?: number;
  hasTask?: boolean;
  shared?: boolean;
  /** Rooms that live on another canonical page. */
  href?: string;
}

export interface DemoPeer {
  id: string;
  name: string;
  kind: "person" | "agent" | "group";
  online?: boolean;
  /** Agent DMs are real agent sessions. */
  sessionKey?: string;
  agentId?: string;
  typing?: boolean;
}

export interface DemoPin {
  id: string;
  label: string;
  /** Dock app id this pin opens in the mini-app panel. */
  appId?: string;
  href?: string;
  live?: boolean;
}

export interface DemoThread {
  id: string;
  title: string;
  replies: ChatMessage[];
}

interface DemoRoomsState {
  rooms: DemoRoom[];
  initial: DemoRoom[] | null;
  seed(rooms: DemoRoom[]): void;
  add(room: DemoRoom): void;
}

/** Demo rooms, including ones created from New room in this browser session. */
export const useDemoRooms = create<DemoRoomsState>((set) => ({
  rooms: [],
  initial: null,
  seed: (rooms) => set((s) => (s.initial ? s : { rooms: [...rooms, ...s.rooms], initial: rooms })),
  add: (room) => set((s) => ({ rooms: [...s.rooms, room] })),
}));

interface DemoPinsState {
  pins: DemoPin[];
  initial: DemoPin[] | null;
  seed(pins: DemoPin[]): void;
  add(pin: DemoPin): void;
}

/** Room pins in demo builds; pinning adds to this on-device list only. */
export const useDemoPins = create<DemoPinsState>((set) => ({
  pins: [],
  initial: null,
  seed: (pins) =>
    set((s) => (s.initial ? s : { pins: [...pins, ...s.pins.filter((p) => !pins.some((x) => x.id === p.id))], initial: pins })),
  add: (pin) => set((s) => (s.pins.some((p) => p.id === pin.id) ? s : { pins: [...s.pins, pin] })),
}));

// Rooms created and pins added under one account or workspace never carry over to another.
onScopeChange(() => {
  useDemoRooms.setState((s) => ({ rooms: s.initial ?? [] }));
  useDemoPins.setState((s) => ({ pins: s.initial ?? [] }));
});
