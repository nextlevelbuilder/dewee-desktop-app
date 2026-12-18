import {
  type EventsPage,
  formatTime,
  type GoogleProduct,
  type RowsPage,
  type SourceBinding,
  sourceProblem,
  type TablePreset,
} from "@dewee/core";
import { Chip, Skeleton, StateNotice } from "@dewee/ui";
import { useEffect, useState } from "react";
import { useAvailability, useLocale, useT } from "../../runtime";
import { refetchPressed } from "../../shared/read-retry";
import { useBindings, useEvents, useGoogleStatus, usePickStatus, useRows, useSourceSteps } from "./hooks";
import { sourcesMessages } from "./messages";
import { BUSINESS_APPS, type BusinessAppId, type BusinessNeed, bindingFor, dayRange, isLowStock, PRESET_COLUMNS } from "./model";

type T = (key: "allDay", vars?: Record<string, string | number>) => string;

/** "From <title> · updated <time>": every widget says where its data came from and when. */
export function SourceLine({ title, snapshotAt }: { title: string; snapshotAt: string }) {
  const t = useT(sourcesMessages);
  const locale = useLocale();
  const at = new Date(snapshotAt);
  return <span className="small muted">{t("from", { title, time: Number.isNaN(at.getTime()) ? "" : formatTime(at, locale) })}</span>;
}

/** Why a read or step failed, as one notice with the next step a person can take. */
export function SourceProblemNotice({
  error,
  need,
  onRetry,
  onReconnect,
}: {
  error: unknown;
  need: BusinessNeed;
  onRetry(): void;
  onReconnect(): void;
}) {
  const t = useT(sourcesMessages);
  const problem = sourceProblem(error);
  const retry = (
    <button type="button" className="btn btn-sm" onClick={onRetry}>
      {t("tryAgain")}
    </button>
  );
  switch (problem.kind) {
    case "not-connected":
      return problem.ownerCanReconnect ? (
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
      return (
        <StateNotice
          title={t("rateTitle")}
          body={problem.retryAfterSeconds ? t("rateBody", { s: problem.retryAfterSeconds }) : t("rateBodyNoTime")}
          action={retry}
        />
      );
    case "unavailable":
      return <StateNotice title={t("unavailableReadTitle")} body={t("unavailableReadBody")} tone="bad" action={retry} />;
    case "forbidden":
      return <StateNotice title={t("forbiddenTitle")} body={t("forbiddenBody")} />;
    case "off":
      return <StateNotice title={t("offTitle")} body={t("offBody")} />;
    default:
      return <StateNotice title={t("failedTitle")} tone="bad" action={retry} />;
  }
}

function eventTime(start: string, end: string, allDay: boolean, locale: ReturnType<typeof useLocale>, t: T): string {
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
              {e.attendeesCount > 1 && <span className="small muted">{t("attendees", { n: e.attendeesCount })}</span>}
            </li>
          ))}
        </ul>
      )}
      {page.truncated && <span className="small muted">{t("moreEvents")}</span>}
      <SourceLine title={page.source.title} snapshotAt={page.snapshotAt} />
    </div>
  );
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v);
}

export function RowsTable({ page, preset }: { page: RowsPage; preset: TablePreset }) {
  const t = useT(sourcesMessages);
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
                  <th key={c.name} scope="col">
                    {c.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows keep the sheet's order for one snapshot
                <tr key={i}>
                  {page.columns.map((c, ci) => (
                    <td key={c.name}>
                      {cellText(row[c.name])}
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
        <span className="small muted">{t("totalRows", { n: page.totalRows })}</span>
        {page.cellErrors > 0 && <span className="small muted">{t("cellErrors", { n: page.cellErrors })}</span>}
      </div>
      <SourceLine title={page.source.title} snapshotAt={page.snapshotAt} />
    </div>
  );
}

const PRODUCT_OF: Record<BusinessNeed["kind"], GoogleProduct> = { calendar: "calendar", table: "sheets" };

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
  const [waiting, setWaiting] = useState(false);
  const [pickId, setPickId] = useState<string>();
  const status = useGoogleStatus(waiting);
  const steps = useSourceSteps();
  const pick = usePickStatus(pickId);
  const pickDone = pick.data?.state === "completed";
  const { refresh } = steps;
  // A finished pick created the table binding: read the bindings again so the app shows it.
  useEffect(() => {
    if (pickDone) void refresh();
  }, [pickDone, refresh]);

  if (status.isPending) return <Skeleton lines={3} />;
  if (status.isError) {
    return (
      <SourceProblemNotice
        error={status.error}
        need={need}
        onRetry={() => void refetchPressed(status)}
        onReconnect={() => steps.connect.mutate([product])}
      />
    );
  }
  const s = status.data;
  if (!s.handoffAvailable) return <StateNotice title={t("unavailableTitle")} body={t("unavailableBody")} />;
  const personal = s.connections.find((c) => c.scope === "personal");
  const stepError = steps.connect.error ?? steps.confirm.error ?? steps.pick.error;

  if (personal?.status === "pending_confirmation") {
    const expires = personal.expiresAt ? new Date(personal.expiresAt) : undefined;
    if (expires && expires.getTime() <= Date.now()) {
      return (
        <StateNotice
          title={t("expiredTitle")}
          body={t("expiredBody")}
          tone="warn"
          action={
            <button type="button" className="btn btn-sm btn-primary" onClick={() => steps.connect.mutate([product])}>
              {t("startAgain")}
            </button>
          }
        />
      );
    }
    return (
      <div className="col" style={{ gap: 8 }}>
        <StateNotice
          title={personal.googleEmail ? t("confirmTitle", { email: personal.googleEmail }) : t("confirmTitleNoEmail")}
          body={expires ? t("confirmBody", { time: formatTime(expires, locale) }) : undefined}
          action={
            <>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={steps.confirm.isPending}
                onClick={() => {
                  setWaiting(false);
                  steps.confirm.mutate();
                }}
              >
                {t("confirm")}
              </button>
              <button type="button" className="btn btn-sm" disabled={steps.cancel.isPending} onClick={() => steps.cancel.mutate()}>
                {t("cancel")}
              </button>
            </>
          }
        />
        {stepError ? <StepError error={stepError} need={need} onStart={() => steps.connect.mutate([product])} /> : null}
      </div>
    );
  }

  const connected = personal?.status === "connected" && personal.products.includes(product);
  if (!connected) {
    const reconnect = personal?.status === "reconnect_required";
    return (
      <div className="col" style={{ gap: 8 }}>
        <StateNotice
          title={reconnect ? t("reconnectTitle") : t("connectTitle")}
          body={
            waiting
              ? t("connecting")
              : need.kind === "calendar"
                ? t("connectCalendarBody")
                : t("connectSheetsBody", { what: t(need.preset === "stock" ? "whatStock" : "whatOrders") })
          }
          action={
            waiting ? (
              <button type="button" className="btn btn-sm" onClick={() => void refetchPressed(status)}>
                {t("checkAgain")}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={steps.connect.isPending}
                onClick={() =>
                  steps.connect.mutate(need.kind === "calendar" ? ["calendar"] : ["sheets"], { onSuccess: () => setWaiting(true) })
                }
              >
                {t("connectGoogle")}
              </button>
            )
          }
        />
        {stepError ? <StepError error={stepError} need={need} onStart={() => steps.connect.mutate([product])} /> : null}
      </div>
    );
  }

  // Connected for calendar: the server binds the person's main calendar at confirm, so the
  // bindings read shows it; nothing more to choose here.
  if (need.kind === "calendar") return <Skeleton lines={2} />;

  if (!s.pickerAvailable) return <StateNotice title={t("pickTitle")} body={t("pickerUnavailableBody")} />;
  const what = t(need.preset === "stock" ? "whatStock" : "whatOrders");
  const picked = pick.data;
  if (picked?.state === "completed") return <Skeleton lines={2} />;
  const failed = picked?.state === "failed" || picked?.state === "expired";
  return (
    <div className="col" style={{ gap: 8 }}>
      <StateNotice
        title={t("pickTitle")}
        tone={failed ? "warn" : "neutral"}
        body={failed ? t("pickFailed") : pickId ? t("picking") : t("pickBody", { what, columns: PRESET_COLUMNS[need.preset].join(", ") })}
        action={
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={steps.pick.isPending}
            onClick={() => steps.pick.mutate(need.preset, { onSuccess: (h) => setPickId(h.pickId) })}
          >
            {t("pickSheet")}
          </button>
        }
      />
      {steps.pick.error ? <StepError error={steps.pick.error} need={need} onStart={() => steps.connect.mutate([product])} /> : null}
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

function CalendarSource({ binding }: { binding: SourceBinding }) {
  const [range] = useState(() => dayRange(new Date()));
  const events = useEvents(binding.id, range);
  const steps = useSourceSteps();
  if (events.isPending) return <Skeleton lines={3} />;
  if (events.isError)
    return (
      <SourceProblemNotice
        error={events.error}
        need={{ kind: "calendar" }}
        onRetry={() => void refetchPressed(events)}
        onReconnect={() => steps.connect.mutate(["calendar"])}
      />
    );
  return <EventsList page={events.data} />;
}

function TableSource({ binding, preset }: { binding: SourceBinding; preset: TablePreset }) {
  const rows = useRows(binding.id);
  const steps = useSourceSteps();
  if (rows.isPending) return <Skeleton lines={4} />;
  if (rows.isError)
    return (
      <SourceProblemNotice
        error={rows.error}
        need={{ kind: "table", preset }}
        onRetry={() => void refetchPressed(rows)}
        onReconnect={() => steps.connect.mutate(["sheets"])}
      />
    );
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
  const need = BUSINESS_APPS[appId];
  if (availability !== "live") return <StateNotice title={t("gatedTitle")} body={t("gatedBody")} />;
  if (bindings.isPending) return <Skeleton lines={3} />;
  if (bindings.isError)
    return <SourceProblemNotice error={bindings.error} need={need} onRetry={() => void refetchPressed(bindings)} onReconnect={() => {}} />;
  const binding = bindingFor(need, bindings.data);
  if (!binding) return <ConnectSource need={need} />;
  return need.kind === "calendar" ? <CalendarSource binding={binding} /> : <TableSource binding={binding} preset={need.preset} />;
}
