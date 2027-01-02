import {
  type CellValue,
  type EventsPage,
  formatDateTime,
  formatNumber,
  formatTime,
  type GoogleConnection,
  type Locale,
  type RowsPage,
  type SourceBinding,
  type SourceColumn,
  sourceProblem,
  type TablePreset,
} from "@dewee/core";
import { Chip, Skeleton, StateNotice } from "@dewee/ui";
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { useAvailability, useLocale, useT } from "../../runtime";
import { refetchPressed } from "../../shared/read-retry";
import { useCertificateCopy } from "../start/use-certificate-warning";
import { useBindings, useEvents, useGoogleStatus, usePickStatus, useRows, useSourceSteps, useSourcesScope } from "./hooks";
import { sourcesMessages } from "./messages";
import {
  BUSINESS_APPS,
  type BusinessAppId,
  type BusinessNeed,
  bindingFor,
  dayRange,
  isLowStock,
  PRESET_COLUMNS,
  PRODUCT_OF,
} from "./model";

type T = (key: keyof (typeof sourcesMessages)["en"], vars?: Record<string, string | number>) => string;

/** A moment with its day: "today at 09:30", or "17 Dec, 09:30" on another day. */
function when(at: Date, locale: Locale, t: T, now = new Date()): string {
  return at.toDateString() === now.toDateString() ? t("todayAt", { time: formatTime(at, locale) }) : formatDateTime(at, locale, now);
}

/** "From <title> · updated <when>": every widget says where its data came from and when. */
export function SourceLine({ title, snapshotAt }: { title: string; snapshotAt: string }) {
  const t = useT(sourcesMessages);
  const locale = useLocale();
  const at = new Date(snapshotAt);
  if (Number.isNaN(at.getTime())) return title ? <span className="small muted">{title}</span> : null;
  const time = when(at, locale, t);
  return <span className="small muted">{title.trim() ? t("from", { title, time }) : t("updatedOnly", { time })}</span>;
}

/** Seconds left until `until` (ms since epoch), counting down once a second; 0 once it passes. */
function useSecondsLeft(until: number | undefined): number {
  const left = () => (until === undefined ? 0 : Math.max(0, Math.ceil((until - Date.now()) / 1000)));
  const [s, setS] = useState(left);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `left` reads only `until`
  useEffect(() => {
    setS(left());
    if (until === undefined) return;
    const id = setInterval(() => {
      const next = left();
      setS(next);
      if (next === 0) clearInterval(id);
    }, 1000);
    return () => clearInterval(id);
  }, [until]);
  return s;
}

/** Whether `at` (an RFC 3339 instant) has passed, turning true on its own when it does. */
function useExpired(at: string | undefined): boolean {
  const time = at ? new Date(at).getTime() : Number.NaN;
  const [expired, setExpired] = useState(() => !Number.isNaN(time) && time <= Date.now());
  useEffect(() => {
    if (Number.isNaN(time)) {
      setExpired(false);
      return;
    }
    const wait = time - Date.now();
    if (wait <= 0) {
      setExpired(true);
      return;
    }
    setExpired(false);
    // Timers past ~24.8 days overflow; a request that long is re-checked on the next render.
    const id = setTimeout(() => setExpired(true), Math.min(wait, 2 ** 31 - 1));
    return () => clearTimeout(id);
  }, [time]);
  return expired;
}

function SignInAgainLink() {
  const t = useT(sourcesMessages);
  const { pathname, search, hash } = useLocation();
  return (
    <Link className="btn btn-sm btn-primary" to="/login" state={{ from: `${pathname}${search}${hash}` }}>
      {t("signInAgain")}
    </Link>
  );
}

function RateLimited({ seconds, onRetry }: { seconds: number | undefined; onRetry(): void }) {
  const t = useT(sourcesMessages);
  const [until] = useState(() => (seconds ? Date.now() + seconds * 1000 : undefined));
  const left = useSecondsLeft(until);
  return (
    <StateNotice
      title={t("rateTitle")}
      body={left > 1 ? t("rateBody", { s: left }) : left === 1 ? t("rateBodyOne") : t("rateBodyNoTime")}
      action={
        <button type="button" className="btn btn-sm" disabled={left > 0} onClick={onRetry}>
          {t("tryAgain")}
        </button>
      }
    />
  );
}

/**
 * Why a read or step failed, as one notice with the next step a person can take. `onReconnect`
 * is left out where no reconnect can help (the bindings list itself failed).
 */
export function SourceProblemNotice({
  error,
  need,
  onRetry,
  onReconnect,
}: {
  error: unknown;
  need: BusinessNeed;
  onRetry(): void;
  onReconnect?(): void;
}) {
  const t = useT(sourcesMessages);
  const certificate = useCertificateCopy();
  const problem = sourceProblem(error);
  const retry = (
    <button type="button" className="btn btn-sm" onClick={onRetry}>
      {t("tryAgain")}
    </button>
  );
  switch (problem.kind) {
    case "not-connected":
      return problem.ownerCanReconnect && onReconnect ? (
        <StateNotice
          title={t("reconnectTitle")}
          body={t("reconnectBody")}
          tone="warn"
          action={
            <button type="button" className="btn btn-sm btn-primary" onClick={onReconnect}>
              {t("connectGoogle")}
            </button>
          }
        />
      ) : (
        <StateNotice title={t("askOwnerTitle")} body={t("askOwnerBody")} tone="warn" />
      );
    case "schema":
      return (
        <StateNotice
          title={t("schemaTitle")}
          body={t("schemaBody", { columns: need.kind === "table" ? PRESET_COLUMNS[need.preset].join(", ") : "" })}
          tone="warn"
          action={retry}
        />
      );
    case "rate-limited":
      return <RateLimited seconds={problem.retryAfterSeconds} onRetry={onRetry} />;
    case "unavailable":
      return (
        <StateNotice
          title={certificate.title(t("unavailableReadTitle"))}
          body={certificate.body(t("unavailableReadBody"))}
          tone="bad"
          action={retry}
        />
      );
    case "expired":
      return <StateNotice title={t("expiredTitle")} body={t("expiredBody")} tone="warn" action={retry} />;
    case "not-set-up":
      return <StateNotice title={t("unavailableTitle")} body={t("unavailableBody")} />;
    case "picker-unavailable":
      return <StateNotice title={t("pickerUnavailableTitle")} body={t("pickerUnavailableBody")} />;
    case "sign-in-again":
      return <StateNotice title={t("signInAgainTitle")} body={t("signInAgainBody")} tone="warn" action={<SignInAgainLink />} />;
    case "gone":
      return (
        <StateNotice
          title={t("goneTitle")}
          body={t("goneBody")}
          tone="warn"
          action={
            <button type="button" className="btn btn-sm" onClick={onRetry}>
              {t("checkSources")}
            </button>
          }
        />
      );
    case "forbidden":
      return <StateNotice title={t("forbiddenTitle")} body={t("forbiddenBody")} />;
    case "off":
      return <StateNotice title={t("offTitle")} body={t("offBody")} />;
    default:
      return <StateNotice title={t("failedTitle")} body={certificate.body(t("failedBody"))} tone="bad" action={retry} />;
  }
}

function eventTime(start: string, end: string, allDay: boolean, locale: Locale, t: T): string {
  if (allDay) return t("allDay");
  const a = new Date(start);
  const b = new Date(end);
  if (Number.isNaN(a.getTime())) return "";
  return Number.isNaN(b.getTime()) ? formatTime(a, locale) : `${formatTime(a, locale)}–${formatTime(b, locale)}`;
}

export function EventsList({ page }: { page: EventsPage }) {
  const t = useT(sourcesMessages);
  const locale = useLocale();
  return (
    <div className="col" style={{ gap: 8 }}>
      {page.events.length === 0 ? (
        <span className="sub s13">{t("noEvents")}</span>
      ) : (
        <ul className="col" style={{ gap: 6, listStyle: "none", margin: 0, padding: 0 }}>
          {page.events.map((e, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the read's order is stable for one snapshot
            <li key={i} className="row s13" style={{ gap: 8 }}>
              <span className="muted" style={{ minWidth: 96 }}>
                {eventTime(e.start, e.end, e.allDay, locale, t)}
              </span>
              <span className="grow">{e.title}</span>
              {e.location && <span className="small muted">{e.location}</span>}
              {e.attendeesCount > 1 && <span className="small muted">{t("attendees", { n: formatNumber(e.attendeesCount, locale) })}</span>}
            </li>
          ))}
        </ul>
      )}
      {page.truncated && <span className="small muted">{t("moreEvents")}</span>}
      <SourceLine title={page.source.title} snapshotAt={page.snapshotAt} />
    </div>
  );
}

const COLUMN_LABELS = {
  sku: "col_sku",
  name: "col_name",
  qty: "col_qty",
  reorder_level: "col_reorder_level",
  order_id: "col_order_id",
  customer: "col_customer",
  status: "col_status",
  total: "col_total",
  updated_at: "col_updated_at",
} as const;

/** A preset column's label in the app's language; any other column keeps the sheet's own name. */
export function columnLabel(name: string, t: T): string {
  return Object.hasOwn(COLUMN_LABELS, name) ? t(COLUMN_LABELS[name as keyof typeof COLUMN_LABELS]) : name;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** A cell for reading: numbers and dates in the app's locale, yes/no for booleans. */
export function cellText(v: CellValue | undefined, column: SourceColumn, locale: Locale, t: T): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? formatNumber(v, locale) : "";
  if (typeof v === "boolean") return t(v ? "yes" : "no");
  if (column.type === "string" && ISO_INSTANT.test(v)) {
    const at = new Date(v);
    if (!Number.isNaN(at.getTime())) return formatDateTime(at, locale);
  }
  return v;
}

export function RowsTable({ page, preset }: { page: RowsPage; preset: TablePreset }) {
  const t = useT(sourcesMessages);
  const locale = useLocale();
  return (
    <div className="col" style={{ gap: 8 }}>
      {page.rows.length === 0 ? (
        <span className="sub s13">{t("noRows")}</span>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="table s13">
            <thead>
              <tr>
                {page.columns.map((c) => (
                  <th key={c.name} scope="col" style={c.type === "number" ? { textAlign: "right" } : undefined}>
                    {columnLabel(c.name, t)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows keep the sheet's order for one snapshot
                <tr key={i}>
                  {page.columns.map((c, ci) => (
                    <td key={c.name} style={c.type === "number" ? { textAlign: "right" } : undefined}>
                      {cellText(row[c.name], c, locale, t)}
                      {ci === 0 && preset === "stock" && isLowStock(row) && (
                        <>
                          {" "}
                          <Chip tone="warn">{t("lowStock")}</Chip>
                        </>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row wrap" style={{ gap: 8 }}>
        <span className="small muted">
          {page.totalRows === 1 ? t("totalRowsOne") : t("totalRows", { n: formatNumber(page.totalRows, locale) })}
        </span>
        {page.cellErrors > 0 && (
          <span className="small muted">
            {page.cellErrors === 1 ? t("cellErrorsOne") : t("cellErrors", { n: formatNumber(page.cellErrors, locale) })}
          </span>
        )}
      </div>
      <SourceLine title={page.source.title} snapshotAt={page.snapshotAt} />
    </div>
  );
}

/** The person's own Google connection, with a Disconnect that asks first, by the account's name. */
function GoogleAccount({ own }: { own: GoogleConnection }) {
  const t = useT(sourcesMessages);
  const steps = useSourceSteps();
  const [asking, setAsking] = useState(false);
  const email = own.googleEmail;
  if (asking) {
    return (
      <div className="col" style={{ gap: 8 }}>
        <StateNotice
          title={email ? t("disconnectAsk", { email }) : t("disconnectAskNoEmail")}
          body={t("disconnectBody")}
          tone="warn"
          action={
            <>
              <button
                type="button"
                className="btn-d btn-sm"
                disabled={steps.disconnect.isPending}
                onClick={() => steps.disconnect.mutate(undefined, { onSuccess: () => setAsking(false) })}
              >
                {t("disconnectConfirm")}
              </button>
              <button type="button" className="btn btn-sm" disabled={steps.disconnect.isPending} onClick={() => setAsking(false)}>
                {t("keep")}
              </button>
            </>
          }
        />
        {steps.disconnect.isError && (
          <span className="small" role="alert">
            {t("disconnectFailed")}
          </span>
        )}
      </div>
    );
  }
  return (
    <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
      <span className="small muted grow">{email ? t("connectedAs", { email }) : t("connectedNoEmail")}</span>
      <button type="button" className="btn btn-sm" onClick={() => setAsking(true)}>
        {t("disconnect")}
      </button>
    </div>
  );
}

/** The Disconnect row under an app, shown only while the person has their own Google connection. */
function OwnGoogleAccount() {
  const status = useGoogleStatus(false);
  const own = status.data?.connections.find((c) => c.scope === "personal");
  if (!own || (own.status !== "connected" && own.status !== "reconnect_required")) return null;
  return <GoogleAccount own={own} />;
}

/** "Check again" for a step the server is still finishing. */
function StillSettingUp({
  title,
  body,
  onCheck,
  again,
}: {
  title: string;
  body: string;
  onCheck(): void;
  /** A way back when the server never finishes: start the step again. */
  again?: { onClick(): void; disabled: boolean };
}) {
  const t = useT(sourcesMessages);
  return (
    <StateNotice
      title={title}
      body={body}
      action={
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="button" className="btn btn-sm" onClick={onCheck}>
            {t("checkSources")}
          </button>
          {again ? (
            <button type="button" className="btn btn-sm" disabled={again.disabled} onClick={again.onClick}>
              {t("connectAgain")}
            </button>
          ) : null}
        </div>
      }
    />
  );
}

/**
 * The empty state of an app with no source yet, as one guided flow: connect Google in the
 * system browser, confirm the account here (only the same person, within the server's window),
 * then, for a table app, pick the spreadsheet in the system browser. Nothing is shown as
 * connected before the server says so.
 */
export function ConnectSource({ need }: { need: BusinessNeed }) {
  const t = useT(sourcesMessages);
  const locale = useLocale();
  const product = PRODUCT_OF[need.kind];
  // The sign-in under way in the browser, until its link expires.
  const [signIn, setSignIn] = useState<{ expiresAt?: string }>();
  const [pickId, setPickId] = useState<string>();
  const signInEnded = useExpired(signIn?.expiresAt);
  const waiting = signIn !== undefined && !signInEnded;
  const status = useGoogleStatus(waiting);
  const steps = useSourceSteps();
  const pick = usePickStatus(pickId);
  const pickDone = pick.data?.state === "completed";
  const { refresh } = steps;
  const own = status.data?.connections.find((c) => c.scope === "personal");
  const confirmEnded = useExpired(own?.status === "pending_confirmation" ? own.expiresAt : undefined);
  // A finished pick created the table binding: read the bindings again so the app shows it.
  useEffect(() => {
    if (pickDone) void refresh();
  }, [pickDone, refresh]);
  // Once the server holds the person's answer, the sign-in in the browser is over.
  useEffect(() => {
    if (own?.status === "pending_confirmation" || own?.status === "connected") setSignIn(undefined);
  }, [own?.status]);

  const startConnect = () => steps.startConnect(product, { onSuccess: (h) => setSignIn({ expiresAt: h.expiresAt }) });
  const cancelSignIn = () => {
    setSignIn(undefined);
    steps.cancel.mutate();
  };
  const startButton = (label: "connectGoogle" | "startAgain") => (
    <button type="button" className="btn btn-sm btn-primary" disabled={steps.connect.isPending} onClick={startConnect}>
      {t(label)}
    </button>
  );

  if (status.isPending) return <Skeleton lines={3} />;
  if (status.isError) {
    return <SourceProblemNotice error={status.error} need={need} onRetry={() => void refetchPressed(status)} onReconnect={startConnect} />;
  }
  const s = status.data;
  if (!s.handoffAvailable) return <StateNotice title={t("unavailableTitle")} body={t("unavailableBody")} />;
  const stepError = steps.connect.error ?? steps.confirm.error ?? steps.cancel.error;
  const stepNotice = stepError ? <StepError error={stepError} need={need} onStart={startConnect} /> : null;

  if (own?.status === "pending_confirmation") {
    if (confirmEnded) {
      return <StateNotice title={t("expiredTitle")} body={t("expiredBody")} tone="warn" action={startButton("startAgain")} />;
    }
    const expires = own.expiresAt ? new Date(own.expiresAt) : undefined;
    return (
      <div className="col" style={{ gap: 8 }}>
        <StateNotice
          title={own.googleEmail ? t("confirmTitle", { email: own.googleEmail }) : t("confirmTitleNoEmail")}
          body={expires && !Number.isNaN(expires.getTime()) ? t("confirmBody", { time: when(expires, locale, t) }) : undefined}
          action={
            <>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={steps.confirm.isPending || steps.cancel.isPending}
                onClick={() => steps.confirm.mutate()}
              >
                {t("confirm")}
              </button>
              <button type="button" className="btn btn-sm" disabled={steps.cancel.isPending} onClick={cancelSignIn}>
                {t("cancel")}
              </button>
            </>
          }
        />
        {stepNotice}
      </div>
    );
  }

  const connected = own?.status === "connected" && own.products.includes(product);
  if (!connected) {
    // A sign-in under way: this one (started here) or one the server reports as waiting on Google.
    const authorizing = waiting || own?.status === "pending_authorization";
    if (authorizing) {
      return (
        <div className="col" style={{ gap: 8 }}>
          <StateNotice
            title={t("authorizingTitle")}
            body={t("connecting")}
            action={
              <>
                <button type="button" className="btn btn-sm" onClick={() => void refetchPressed(status)}>
                  {t("checkAgain")}
                </button>
                {startButton("startAgain")}
                <button type="button" className="btn btn-sm" disabled={steps.cancel.isPending} onClick={cancelSignIn}>
                  {t("cancel")}
                </button>
              </>
            }
          />
          {stepNotice}
        </div>
      );
    }
    if (signInEnded) {
      return (
        <div className="col" style={{ gap: 8 }}>
          <StateNotice title={t("expiredTitle")} body={t("expiredBody")} tone="warn" action={startButton("startAgain")} />
          {stepNotice}
        </div>
      );
    }
    const reconnect = own?.status === "reconnect_required";
    return (
      <div className="col" style={{ gap: 8 }}>
        <StateNotice
          title={reconnect ? t("reconnectTitle") : t("connectTitle")}
          body={
            need.kind === "calendar"
              ? t("connectCalendarBody")
              : t("connectSheetsBody", { what: t(need.preset === "stock" ? "whatStock" : "whatOrders") })
          }
          action={startButton("connectGoogle")}
        />
        {stepNotice}
      </div>
    );
  }

  // Connected for calendar: the server binds the person's main calendar at confirm, so the
  // bindings read shows it once it is ready.
  if (need.kind === "calendar") {
    // Connecting again and confirming binds the main calendar anew, so a binding that was removed
    // for good has a way back.
    return (
      <div className="col" style={{ gap: 8 }}>
        <StillSettingUp
          title={t("calendarWaitTitle")}
          body={t("calendarWaitBody")}
          onCheck={() => void refresh()}
          again={{ onClick: startConnect, disabled: steps.connect.isPending }}
        />
        {stepNotice}
      </div>
    );
  }

  if (!s.pickerAvailable) return <StateNotice title={t("pickerUnavailableTitle")} body={t("pickerUnavailableBody")} />;
  const what = t(need.preset === "stock" ? "whatStock" : "whatOrders");
  const picked = pick.data;
  if (picked?.state === "completed") {
    return <StillSettingUp title={t("pickDoneTitle")} body={t("pickDoneBody")} onCheck={() => void refresh()} />;
  }
  const failed = picked?.state === "failed" || picked?.state === "expired";
  return (
    <div className="col" style={{ gap: 8 }}>
      <StateNotice
        title={t("pickTitle")}
        tone={failed ? "warn" : "neutral"}
        body={
          failed
            ? t("pickFailed")
            : pickId && !pick.isError
              ? t("picking")
              : t("pickBody", { what, columns: PRESET_COLUMNS[need.preset].join(", ") })
        }
        action={
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={steps.pick.isPending}
            onClick={() => steps.startPick(need.preset, { onSuccess: (h) => setPickId(h.pickId) })}
          >
            {t("pickSheet")}
          </button>
        }
      />
      {pick.isError ? (
        <SourceProblemNotice error={pick.error} need={need} onRetry={() => void refetchPressed(pick)} onReconnect={startConnect} />
      ) : null}
      {steps.pick.error ? <StepError error={steps.pick.error} need={need} onStart={startConnect} /> : null}
    </div>
  );
}

function StepError({ error, need, onStart }: { error: unknown; need: BusinessNeed; onStart(): void }) {
  const t = useT(sourcesMessages);
  if (sourceProblem(error).kind === "expired") {
    return (
      <StateNotice
        title={t("expiredTitle")}
        body={t("expiredBody")}
        tone="warn"
        action={
          <button type="button" className="btn btn-sm btn-primary" onClick={onStart}>
            {t("startAgain")}
          </button>
        }
      />
    );
  }
  return <SourceProblemNotice error={error} need={need} onRetry={onStart} onReconnect={onStart} />;
}

function CalendarSource({ binding, onGone }: { binding: SourceBinding; onGone(): void }) {
  const [range] = useState(() => dayRange(new Date()));
  const events = useEvents(binding.id, range);
  const steps = useSourceSteps();
  if (events.isPending) return <Skeleton lines={3} />;
  if (events.isError) {
    const gone = sourceProblem(events.error).kind === "gone";
    return (
      <SourceProblemNotice
        error={events.error}
        need={{ kind: "calendar" }}
        onRetry={gone ? onGone : () => void refetchPressed(events)}
        onReconnect={() => steps.startConnect("calendar")}
      />
    );
  }
  return <EventsList page={events.data} />;
}

function TableSource({ binding, preset, onGone }: { binding: SourceBinding; preset: TablePreset; onGone(): void }) {
  const rows = useRows(binding.id);
  const steps = useSourceSteps();
  if (rows.isPending) return <Skeleton lines={4} />;
  if (rows.isError) {
    const gone = sourceProblem(rows.error).kind === "gone";
    return (
      <SourceProblemNotice
        error={rows.error}
        need={{ kind: "table", preset }}
        onRetry={gone ? onGone : () => void refetchPressed(rows)}
        onReconnect={() => steps.startConnect("sheets")}
      />
    );
  }
  return <RowsTable page={rows.data} preset={preset} />;
}

/**
 * One business mini-app (calendar, stock, orders) over the connected-source reads. Off,
 * gated or loading never falls back to sample data: each state says what it is.
 */
export function BusinessAppView({ appId }: { appId: BusinessAppId }) {
  const t = useT(sourcesMessages);
  const availability = useAvailability("apps-business");
  const bindings = useBindings();
  // A workspace switch starts every step over: nothing begun in one workspace carries over.
  const ws = useSourcesScope();
  const need = BUSINESS_APPS[appId];
  if (availability !== "live") return <StateNotice title={t("gatedTitle")} body={t("gatedBody")} />;
  if (bindings.isPending) return <Skeleton lines={3} />;
  if (bindings.isError) return <SourceProblemNotice error={bindings.error} need={need} onRetry={() => void refetchPressed(bindings)} />;
  const binding = bindingFor(need, bindings.data);
  const onGone = () => void refetchPressed(bindings);
  return (
    <div className="col" style={{ gap: 12 }}>
      {!binding ? (
        <ConnectSource key={ws} need={need} />
      ) : need.kind === "calendar" ? (
        <CalendarSource binding={binding} onGone={onGone} />
      ) : (
        <TableSource binding={binding} preset={need.preset} onGone={onGone} />
      )}
      <OwnGoogleAccount key={`account-${ws}`} />
    </div>
  );
}
