/**
 * Client-side conversation model. Wire payloads are parsed into these shapes at the
 * transport boundary (see parse.ts); UI code never reads raw Gateway frames.
 */

import type { ClientReason, HistoryAttachment, MediaRef } from "@dewee/core";
import type { TurnRefusal } from "./errors";
import type { SetupCard } from "./setup-card";
import type { TypeRefusal } from "./use-attachments";

/** Delivery state of a message the user typed on this device. */
export type DeliveryState =
  /** Request dispatched, waiting for the server to accept it. */
  | "sending"
  /** Never left this device (offline when sent); safe to send automatically when back online. */
  | "queued"
  /** Dispatched but the outcome is unknown; must be reconciled with history before any retry. */
  | "unknown"
  /** The server definitively refused it; the user may retry or delete. */
  | "failed"
  | "sent";

export interface Author {
  kind: "me" | "person" | "agent";
  /** Empty when the server sent no name; the UI shows a neutral label, never an id. */
  name: string;
}

export interface ThreadSummary {
  id: string;
  count: number;
  lastAt?: number;
  /** Name of the latest replier, shown as an avatar next to the summary. */
  lastBy?: Author;
}

export interface ChatMessage {
  id: string;
  author: Author;
  text: string;
  /** Epoch milliseconds; undefined when the server sent no usable time (shown without one). */
  at?: number;
  /** An agent's words before it used a tool, or a tool's files: not the reply its turn ended with. */
  midTurn?: boolean;
  /** Only for messages typed on this device that are not yet confirmed. */
  delivery?: DeliveryState;
  /**
   * Why a "failed" send was refused, and whether sending again can help: the server's
   * `reason`, or a `clientReason` this client wrote, shown in the person's language.
   * `fileRefusal`: the server refused the type of a file the turn names, explained by its
   * reason code in the person's language, with the next step (a new message), never in the
   * server's words.
   * `retryAt` (epoch ms) is when a rate limit allows sending it again; an "unknown" send
   * carries a failure only for that wait. Neither Retry nor "Check and retry" runs before then.
   */
  failure?: {
    retryable: boolean;
    refused?: TurnRefusal;
    clientReason?: ClientReason;
    fileRefusal?: TypeRefusal;
    retryAt?: number;
  };
  /** An "unknown" send whose check against history could not be completed. */
  checkFailed?: boolean;
  /**
   * An earlier attempt to send it ended with an unknown outcome, so when it waits ("queued") it is
   * checked against history before it goes out.
   */
  afterUnknown?: boolean;
  /** Agent this message was addressed to when it differs from the conversation's own. */
  toAgentId?: string;
  /**
   * Files sent with a message typed on this device, by the server's references to its
   * uploads. Memory only, like every unsettled message: a reference is good only for the
   * turn that uses it.
   */
  media?: MediaRef[];
  /**
   * Files a history turn holds: an agent's (a screenshot, say), or those a person's turn carried
   * (kind, name and size, display only). Never a token.
   */
  attachments?: HistoryAttachment[];
  /**
   * The names of the files sent with an own message in history, carried over from its copy
   * typed on this device, for a server whose history does not list a turn's files. A file
   * history does list is shown once (`sentFiles`). Memory only.
   */
  fileNames?: string[];
  /** The upload reference of each of `fileNames`, by position, for a preview this device holds. Memory only. */
  fileRefs?: string[];
  /** The own rows with these words history held when this one was sent (`copyKey`), once history was read. Memory only. */
  ownHeld?: string[];
  /**
   * On a history row: the message of this device it took over (`copyKey`), when the reducer can
   * tell which one, so what the person did to that message carries over. Memory only.
   */
  tookOver?: string;
  /** Own messages already in history when this one was sent; used to reconcile without clocks. */
  ownBefore?: number;
  /**
   * A send still in flight whose copy history already appears to hold: hidden so it never
   * shows twice, and shown again if the server then refuses it.
   */
  landed?: boolean;
  /**
   * Its send ended with an unknown outcome and history appears to hold it: shown as
   * "Couldn't confirm" until the user checks. See `reconcileLocal` for the full rule.
   */
  unconfirmed?: boolean;
  /** Agent reply scoped to the person who asked ("for {name}"). */
  forName?: string;
  widget?: WidgetData;
  /** A setup card the agent showed, as a row of its own (display only). Memory only: history lists none. */
  setupCard?: SetupCard;
  /**
   * The turn that hands an answered setup card to the agent: kept so that the card's run is not
   * taken for an earlier question's, and never shown (`visibleMessages`). It carries no words.
   */
  cardTurn?: boolean;
  thread?: ThreadSummary;
  seenBy?: string;
  edited?: boolean;
  /** Agent reply that ended early (stopped or failed) with partial content. */
  interrupted?: "stopped" | "failed";
  /**
   * The run that wrote this agent reply, as the server named it when the run started on this
   * device's stream (`chat.started` `run_id`). History rows carry no run id, so only replies
   * streamed here have one (carried onto their history copy while this state lasts). Memory only.
   */
  runId?: string;
  /**
   * The agent rows with the same words history held when this streamed reply was written here
   * (id and stored time), so its own copy is told apart from them later. Memory only.
   */
  heldCopies?: string[];
}

/* ---------- Typed widgets: agents answer with structured data, never HTML. ---------- */

export type StepStatus = "done" | "waiting" | "pending";

export interface TaskWidgetData {
  kind: "task";
  taskId: string;
  title: string;
  steps: { label: string; source?: string; status: StepStatus }[];
  traceId?: string;
}

/**
 * Approval request in a conversation. Live builds render it only from the server's
 * approval record (`approvalId`, a proposed wire field); the descriptive fields serve
 * labelled demo samples and are never treated as authority.
 */
export interface ApprovalWidgetData {
  kind: "approval";
  approvalId?: string;
  deciderId?: string;
  deciderName?: string;
  action?: string;
  attachment?: string;
  amount?: number;
  /** ISO 4217 code; an amount without a currency is not shown. */
  currency?: string;
  expiresAt?: number;
}

export interface CompareBarsData {
  kind: "compare";
  title: string;
  snapshotAt?: number;
  source: string;
  /** Dock app id of the live source (proposed wire field); matched by id, never by name. */
  sourceAppId?: string;
  legend: [string, string];
  rows: { label: string; a: number; b: number }[];
}

export interface ColumnChartData {
  kind: "columns";
  title: string;
  values: number[];
  labels?: string[];
}

export interface MiniAppCardData {
  kind: "miniapp";
  /** Dock app id (proposed wire field). Name, icon and trust come from the installed catalog. */
  appId: string;
  /** Name the sender used; shown only when the app is not installed. */
  appName: string;
  page: string;
  version: string;
  summary: string;
  detail: string;
}

export interface TableWidgetData {
  kind: "table";
  title: string;
  rows: { label: string; value: string }[];
  footer?: string;
}

export interface FormWidgetData {
  kind: "form";
  title: string;
  fields: { label: string; value: string }[];
}

export interface ChecklistWidgetData {
  kind: "checklist";
  title: string;
  items: { label: string; done: boolean }[];
}

export interface CalendarWidgetData {
  kind: "calendar";
  title: string;
  /** ISO dates (yyyy-mm-dd) of the week, Monday first; `today` is highlighted. */
  days: string[];
  today: string;
}

export interface BoardWidgetData {
  kind: "board";
  title: string;
  columns: { title: string; cards: string[] }[];
}

export interface FileWidgetData {
  kind: "file";
  name: string;
  pages: number;
  bytes: number;
  scan: "clean" | "scanning" | "blocked";
}

export interface MetricWidgetData {
  kind: "metric";
  title: string;
  value: number;
  delta: number;
}

export interface StatusWidgetData {
  kind: "status";
  title: string;
  items: { label: string; ok: boolean; detail: string }[];
}

export type WidgetData =
  | TaskWidgetData
  | ApprovalWidgetData
  | CompareBarsData
  | ColumnChartData
  | MiniAppCardData
  | TableWidgetData
  | FormWidgetData
  | ChecklistWidgetData
  | CalendarWidgetData
  | BoardWidgetData
  | FileWidgetData
  | MetricWidgetData
  | StatusWidgetData;

export type WidgetKind = WidgetData["kind"];

/* ---------- Directory entries (sidebars, pickers). ---------- */

export interface AgentSummary {
  id: string;
  name: string;
}

export interface SessionSummary {
  key: string;
  agentId?: string;
  title: string;
  updatedAt?: number;
}
