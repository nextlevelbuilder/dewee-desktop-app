import type { Availability } from "@dewee/core";
import { useSyncExternalStore } from "react";
import type { Platform } from "../../runtime";

/**
 * PROPOSAL: the renderer's view of one local stop lane held by the Device Broker
 * (`crates/device-broker`, `StopLane`). Running, paused, or stopped; stopped is terminal.
 *
 * No host provides a lane yet: the native trusted window and the broker process are not
 * built, so nothing in this build can reach these controls. A host that implements this
 * must make `stop` and `pause` synchronous local calls that never wait on the network, so
 * they work offline, and must only ever let `resume` come from this trusted local UI,
 * never from the relay or an agent.
 */
export type LaneState = "running" | "paused" | "stopped";

export interface ControlLane {
  state(): LaneState;
  subscribe(listener: () => void): () => void;
  /** Running to paused. No network; returns once the lane is paused. */
  pause(): void;
  /** Paused to running. Trusted local UI only; commands admitted before the pause never run. */
  resume(): void;
  /** Any state to stopped, for good. No network; returns once nothing more can dispatch. */
  stop(): void;
}

/**
 * PROPOSAL: what the trusted consent prompt shows. Display text only: the prompt's answer
 * mints nothing. The Gateway issues any grant, and the broker checks it again before an
 * effect. Names come from the verified request, never from agent-written text; the one
 * exception is `reason`, which the prompt shows apart, as the agent's own words.
 */
export interface ConsentRequest {
  agentName: string;
  /** The exact app, window, origin or folder, as the person knows it. */
  resourceLabel: string;
  /** Human labels of the requested actions. */
  actionLabels: readonly string[];
  access: "observe" | "control";
  presence: "background" | "foreground";
  durationMinutes: number;
  /**
   * The agent's own explanation, written by the model and untrusted, if it gave one. The
   * host passes it only after the broker's `parse_grant_request` accepted it as bounded
   * plain text (no controls, invisible format characters or line separators). The prompt
   * shows it as plain text, never markup or links, labelled as the agent's words.
   */
  reason?: string;
}

export type ConsentAnswer = "allow" | "deny";

/**
 * Dark and default-off. The controls render only in Dewee Desktop and only when the
 * `computer-use` capability is `live`. Nothing turns it live today: it has no server
 * entry in `SERVER_ENTRIES`, so a server-read map keeps it `gated`, and the demo map holds
 * it `dark`. A browser tab never renders them, whatever the map says.
 */
export function controlsEnabled(platform: Platform, availability: Availability): boolean {
  return platform === "desktop" && availability === "live";
}

/** Follows a lane's state. */
export function useLaneState(lane: ControlLane): LaneState {
  return useSyncExternalStore(
    (cb) => lane.subscribe(cb),
    () => lane.state(),
  );
}
