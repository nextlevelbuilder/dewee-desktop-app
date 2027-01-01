import {
  type ConnectionState,
  clientReasonOf,
  DEVBOX_NOT_DONE,
  DEVBOX_NOT_REPEATED,
  DEVBOX_NOT_SENT,
  DEVBOX_RUNTIME_UNAVAILABLE,
  type Devbox,
  type DevboxAction,
  type DevboxActionResult,
  type DevboxList,
  isNoAnswer,
  parseDevboxActionResult,
  RpcError,
  relayCodeOf,
} from "@dewee/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { useDevboxes, useDevboxKeys } from "./use-devboxes";

/** How long a woken box is followed every few seconds; after that the usual reads go on. */
export const FOLLOW_LIMIT_MS = 10 * 60_000;

const METHOD = { wake: "devboxes.wake", sleep: "devboxes.sleep", stop: "devboxes.stop" } as const;

/** What a refused or lost action means for the person. */
export type ControlFailure =
  | "changed"
  | "busy"
  | "tasks"
  | "capacity"
  | "unavailable"
  | "unknown"
  | "notRepeated"
  | "notDone"
  | "notSent"
  | "certificate"
  | "limited"
  | "signedOut"
  | "denied"
  | "gone"
  | "refused";

const BY_CODE: ReadonlyMap<string | undefined, ControlFailure> = new Map([
  ["devbox_changed", "changed"],
  ["conflict", "changed"],
  ["devbox_busy", "busy"],
  ["devbox_tasks_running", "tasks"],
  ["devbox_capacity", "capacity"],
  [DEVBOX_NOT_REPEATED, "notRepeated"],
  [DEVBOX_NOT_DONE, "notDone"],
  [DEVBOX_NOT_SENT, "notSent"],
  // Refused before anything ran, whatever the host says about trying again.
  ["rate_limited", "limited"],
]);

function detailsOf(err: unknown): { reason?: unknown; certificate_changed?: unknown; certificate_untrusted?: unknown } {
  return (err instanceof RpcError && err.details) || {};
}

/**
 * Only a clear refusal, or a host that knows the action never left it, says that nothing happened.
 * A certificate that is refused ends the connection before anything is sent. No answer,
 * one that can't be read, a server failure and any code that can't rule it out leave the result
 * unknown.
 */
export function controlFailure(err: unknown, connection: ConnectionState): ControlFailure {
  if (detailsOf(err).certificate_changed === true || detailsOf(err).certificate_untrusted === true) return "certificate";
  if (clientReasonOf(err) === "incomplete-request") return "notSent";
  const code = relayCodeOf(err);
  const known = BY_CODE.get(code);
  if (known) return known;
  if (code === DEVBOX_RUNTIME_UNAVAILABLE) return detailsOf(err).reason === "devbox_unavailable" ? "unavailable" : "unknown";
  const c = classifyEffect(err, connection);
  if (c.held) return "notSent";
  if (isNoAnswer(err) || c.mayHaveRun) return "unknown";
  switch (c.kind) {
    case "rate-limited":
      return "limited";
    case "signed-out":
      return "signedOut";
    case "denied":
    case "not-member":
      return "denied";
    case "not-found":
      return "gone";
    case "invalid":
    case "unsupported":
      return "refused";
    default:
      return "unknown";
  }
}

/** The failures that say nothing about the box, so the one shown is as good as it was. */
const REREAD_NOT_NEEDED: ReadonlySet<ControlFailure> = new Set(["notSent", "notDone", "certificate", "limited"]);

/** The failures that make sense only while the box is in the state the button was pressed in. */
const ABOUT_PRESSED_STATE: ReadonlySet<ControlFailure> = new Set(["busy", "capacity", "unavailable", "notRepeated"]);

export type NoteKind = Exclude<ControlFailure, "tasks"> | "on" | "asleep" | "off" | "taken" | "starting" | "slow" | "startFailed" | "kept";

export interface ControlNote {
  kind: NoteKind;
  /** The note is about this state, and goes for good once the box leaves it. */
  state?: string;
  /** The same for a box that left the state and came back: its revision is another one. */
  revision?: string;
  /** Written while the box had to be read again: the first read says which box it is about. */
  unread?: boolean;
  checksWaiting?: boolean;
}

/** One box's controls between a press and what came of it. */
export interface BoxControl {
  /** Sent and not answered yet, with the state it was pressed in. */
  sending?: { action: DevboxAction; state: string };
  /** The server said work is running: waits for the person, with the state and revision they acted on. */
  confirm?: { action: "sleep" | "stop"; state: string; revision: string };
  note?: ControlNote;
  /** A woken box is followed until this time. */
  followUntil?: number;
  /** Nothing is offered until the list was read more often than this. */
  readsBefore?: number;
}

/** Whether the box is no longer the one the note was written for. */
export const movedOn = (note: ControlNote, box: Devbox): boolean =>
  (note.state !== undefined && note.state !== box.state) ||
  (note.revision !== undefined && box.revision !== undefined && note.revision !== box.revision);

function answered(action: DevboxAction, { devbox, checksWaiting }: DevboxActionResult): BoxControl {
  const { state } = devbox;
  if (action === "wake" && state === "provisioning")
    return { note: { kind: "starting", state, checksWaiting }, followUntil: Date.now() + FOLLOW_LIMIT_MS };
  const kind = state === "ready" ? "on" : state === "sleeping" ? "asleep" : state === "stopped" ? "off" : "taken";
  return { note: { kind, state, checksWaiting } };
}

/**
 * The DevBox list and what this person asked of its boxes. Each press is sent once: nothing here
 * sends anything again, and work is interrupted only by `confirm`, after the person said so. It all
 * belongs to one mounted screen of one workspace and account; an answer that comes later is dropped.
 */
export function useDevboxControl() {
  const { transport } = useRuntime();
  const queryClient = useQueryClient();
  const keys = useDevboxKeys();
  const [controls, setControls] = useState<Record<string, BoxControl>>({});
  const list = useDevboxes({ often: Object.values(controls).some((c) => c.followUntil !== undefined) });
  const boxes = list.data?.devboxes;
  const reads = queryClient.getQueryState(keys.list)?.dataUpdateCount ?? 0;

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A second press lands before the first one has rendered, so this is not state.
  const busy = useRef(new Set<string>());
  const latest = useRef(controls);
  latest.current = controls;
  const set = useCallback((id: string, control: BoxControl) => setControls((all) => ({ ...all, [id]: control })), []);

  const settle = async (id: string, action: DevboxAction, result: DevboxActionResult) => {
    // A read that left before the answer would put the old state back.
    await queryClient.cancelQueries({ queryKey: keys.list, exact: true });
    if (!mounted.current) return;
    queryClient.setQueryData<DevboxList>(
      keys.list,
      (shown) => shown && { ...shown, devboxes: shown.devboxes.map((b) => (b.id === id ? { ...result.devbox, id } : b)) },
    );
    set(id, answered(action, result));
    // That answer is about one box. Another one that waits to be read again still has to be.
    const before = queryClient.getQueryState(keys.list)?.dataUpdateCount ?? 0;
    const mustRead = Object.entries(latest.current).filter(([other, c]) => other !== id && c.readsBefore !== undefined);
    if (mustRead.length > 0) {
      setControls((all) => ({ ...all, ...Object.fromEntries(mustRead.map(([other]) => [other, { ...all[other], readsBefore: before }])) }));
      void queryClient.refetchQueries({ queryKey: keys.list, exact: true });
    }
    void queryClient.invalidateQueries({ queryKey: keys.tasks(id), exact: true });
  };

  /** The box as last read. */
  const shownBox = (id: string) => queryClient.getQueryData<DevboxList>(keys.list)?.devboxes.find((b) => b.id === id);

  const fail = (id: string, kind: Exclude<ControlFailure, "tasks">, pressedIn: string) => {
    if (REREAD_NOT_NEEDED.has(kind)) {
      const box = shownBox(id);
      return set(id, { note: { kind, state: box?.state, revision: box?.revision } });
    }
    const note = { kind, unread: true, ...(ABOUT_PRESSED_STATE.has(kind) ? { state: pressedIn } : {}) };
    set(id, { note, readsBefore: queryClient.getQueryState(keys.list)?.dataUpdateCount ?? 0 });
    void queryClient.refetchQueries({ queryKey: keys.list, exact: true });
    void queryClient.invalidateQueries({ queryKey: keys.tasks(id), exact: true });
  };

  const send = async (id: string, action: DevboxAction, state: string, revision: string, interrupt: boolean) => {
    if (busy.current.has(id)) return;
    busy.current.add(id);
    set(id, { sending: { action, state } });
    try {
      const params = { devboxId: id, revision, ...(interrupt ? { interruptTasks: true } : {}) };
      const raw = await transport.request(METHOD[action], params);
      if (!mounted.current) return;
      const result = parseDevboxActionResult(raw, id);
      if (result) await settle(id, action, result);
      else fail(id, "unknown", state);
    } catch (err) {
      if (!mounted.current) return;
      const kind = controlFailure(err, transport.state());
      if (kind !== "tasks") fail(id, kind, state);
      else if (action === "wake") fail(id, "refused", state);
      else set(id, { confirm: { action, state, revision } });
    } finally {
      busy.current.delete(id);
    }
  };

  const waiting = (id: string) => {
    const { readsBefore } = controls[id] ?? {};
    return readsBefore !== undefined && reads <= readsBefore;
  };

  // A note stays while reads show the box it was written for, and goes for good once it moved on.
  useEffect(() => {
    if (!boxes) return;
    for (const [id, control] of Object.entries(controls)) {
      const { note, readsBefore, followUntil } = control;
      if (!note || followUntil !== undefined || (readsBefore !== undefined && reads <= readsBefore)) continue;
      const box = boxes.find((b) => b.id === id);
      let next: BoxControl;
      if (!box || movedOn(note, box)) next = {};
      else if (note.unread) next = { note: { ...note, unread: undefined, state: box.state, revision: box.revision } };
      else continue;
      // A press made meanwhile has replaced the note already.
      setControls((all) => (all[id] === control ? { ...all, [id]: next } : all));
    }
  }, [boxes, controls, reads]);

  // A followed box that settled, or left the list.
  useEffect(() => {
    if (!boxes) return;
    for (const [id, control] of Object.entries(controls)) {
      if (control.followUntil === undefined) continue;
      const state = boxes.find((b) => b.id === id)?.state;
      if (state === "provisioning") continue;
      const kind = state === "ready" ? "on" : state === "failed" ? "startFailed" : "taken";
      set(id, state === undefined ? {} : { note: { kind, state } });
    }
  }, [boxes, controls, set]);

  useEffect(() => {
    const timers = Object.entries(controls).flatMap(([id, { followUntil }]) =>
      followUntil === undefined
        ? []
        : [setTimeout(() => set(id, { note: { kind: "slow", state: "provisioning" } }), Math.max(0, followUntil - Date.now()))],
    );
    return () => timers.forEach(clearTimeout);
  }, [controls, set]);

  return {
    list,
    /** What is going on with one box. */
    of: (id: string): BoxControl => controls[id] ?? {},
    /** The box has to be read again before anything more is offered. */
    waiting,
    press: (box: Devbox, action: DevboxAction) => {
      const control = controls[box.id];
      if (box.canControl !== true || box.revision === undefined || control?.sending || control?.confirm || waiting(box.id)) return;
      void send(box.id, action, box.state, box.revision, false);
    },
    /** The person said to interrupt the work. It names the state they acted on, not a later one. */
    confirm: (id: string) => {
      const asked = controls[id]?.confirm;
      if (asked) void send(id, asked.action, asked.state, asked.revision, true);
    },
    /** The person let the work go on. A box that moved on meanwhile is not called unchanged. */
    keep: (id: string) => {
      const box = shownBox(id);
      const asked = controls[id]?.confirm;
      const same = box && asked && !movedOn({ kind: "kept", state: asked.state, revision: asked.revision }, box);
      set(id, same ? { note: { kind: "kept", state: box.state, revision: box.revision } } : {});
    },
  };
}

export type DevboxControl = ReturnType<typeof useDevboxControl>;
