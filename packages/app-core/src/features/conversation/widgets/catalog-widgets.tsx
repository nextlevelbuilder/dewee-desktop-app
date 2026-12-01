import { formatNumber } from "@dewee/core";
import { Chip, Icon } from "@dewee/ui";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useLocale, useT } from "../../../runtime";
import type {
  BoardWidgetData,
  CalendarWidgetData,
  ChecklistWidgetData,
  ColumnChartData,
  FileWidgetData,
  FormWidgetData,
  MetricWidgetData,
  StatusWidgetData,
} from "../types";
import { OffButton } from "../ui-helpers";
import { widgetMessages } from "../widget-messages";

function Frame({ kind, title, children, footer }: { kind: string; title: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="widget" style={{ maxWidth: "none" }}>
      <div className="whead">
        <span className="trust off">{kind}</span>
        <b className="grow">{title}</b>
      </div>
      <div style={{ padding: "12px 14px" }}>{children}</div>
      {footer && <div className="wfoot">{footer}</div>}
    </div>
  );
}

export function ColumnsWidget({ data }: { data: ColumnChartData }) {
  const t = useT(widgetMessages);
  const max = Math.max(1, ...data.values);
  return (
    <Frame kind={t("columns")} title={data.title}>
      <ul className="sr">
        {data.values.map((v, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: series values are positional
          <li key={i}>{`${data.labels?.[i] ?? i + 1}: ${v}`}</li>
        ))}
      </ul>
      <div className="row" style={{ alignItems: "flex-end", gap: 6, height: 80 }} aria-hidden="true">
        {data.values.map((v, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: series values are positional
          <span key={i} style={{ flex: 1, height: `${(v / max) * 100}%`, background: "var(--accent)", borderRadius: "3px 3px 0 0" }} />
        ))}
      </div>
    </Frame>
  );
}

export function FormWidget({ data }: { data: FormWidgetData }) {
  const t = useT(widgetMessages);
  const [values, setValues] = useState(() => data.fields.map((f) => f.value));
  const [submitted, setSubmitted] = useState(false);
  return (
    <Frame kind={t("form")} title={data.title}>
      <form
        className="col"
        style={{ gap: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          setSubmitted(true);
        }}
      >
        {data.fields.map((f, i) => (
          <label key={f.label} className="field">
            {f.label}
            <input
              className="input"
              value={values[i] ?? ""}
              onChange={(e) => setValues((v) => v.map((x, j) => (j === i ? e.target.value : x)))}
            />
          </label>
        ))}
        <div className="row wrap">
          <button type="submit" className="btn-p btn-sm">
            {t("submit")}
          </button>
          {submitted && (
            <span className="small muted" role="status">
              {t("sampleOnly")}
            </span>
          )}
        </div>
      </form>
    </Frame>
  );
}

export function ChecklistWidget({ data }: { data: ChecklistWidgetData }) {
  const t = useT(widgetMessages);
  const [items, setItems] = useState(data.items);
  return (
    <Frame kind={t("checklist")} title={data.title}>
      <div className="col s13" style={{ gap: 6 }}>
        {items.map((it, i) => (
          <label key={it.label} className="row">
            <input
              type="checkbox"
              checked={it.done}
              onChange={() => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, done: !x.done } : x)))}
            />
            {it.label}
          </label>
        ))}
      </div>
    </Frame>
  );
}

export function CalendarWidget({ data }: { data: CalendarWidgetData }) {
  const t = useT(widgetMessages);
  const locale = useLocale();
  const weekday = new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { weekday: "short" });
  const full = new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { weekday: "long", day: "numeric", month: "long" });
  return (
    <Frame kind={t("calendar")} title={data.title}>
      <ol
        className="small"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
          gap: 4,
          textAlign: "center",
          listStyle: "none",
          margin: 0,
          padding: 0,
        }}
      >
        {data.days.map((iso) => {
          const d = new Date(`${iso}T00:00:00`);
          const today = iso === data.today;
          return (
            <li key={iso} className="col" style={{ gap: 4 }} aria-current={today ? "date" : undefined} aria-label={full.format(d)}>
              <span className="muted" aria-hidden="true">
                {weekday.format(d)}
              </span>
              <span
                aria-hidden="true"
                style={{
                  padding: "6px 0",
                  borderRadius: 8,
                  background: today ? "var(--accent)" : "var(--paper-2)",
                  color: today ? "var(--accent-contrast)" : undefined,
                }}
              >
                {d.getDate()}
              </span>
            </li>
          );
        })}
      </ol>
    </Frame>
  );
}

export function BoardWidget({ data }: { data: BoardWidgetData }) {
  const t = useT(widgetMessages);
  return (
    <Frame kind={t("board")} title={data.title}>
      <div className="small" style={{ display: "grid", gridTemplateColumns: `repeat(${data.columns.length}, minmax(0, 1fr))`, gap: 6 }}>
        {data.columns.map((c) => (
          <section key={c.title} className="col" style={{ gap: 4 }} aria-label={c.title}>
            <b>{c.title}</b>
            {c.cards.map((card) => (
              <span key={card} className="card" style={{ padding: 6 }}>
                {card}
              </span>
            ))}
          </section>
        ))}
      </div>
    </Frame>
  );
}

export function FileWidget({ data }: { data: FileWidgetData }) {
  const t = useT(widgetMessages);
  const locale = useLocale();
  const scan = data.scan === "clean" ? t("scanClean") : data.scan === "scanning" ? t("scanning") : t("scanBlocked");
  return (
    <Frame kind={t("file")} title={data.name}>
      <div className="row">
        <Icon name="knowledge" size={22} />
        <div className="grow s13">
          <b>{t("filePages", { pages: data.pages, size: formatNumber(Math.round(data.bytes / 1024), locale) })}</b>
          <div className="small row" style={{ gap: 6 }}>
            <span className="live" aria-hidden="true" style={data.scan === "clean" ? undefined : { background: "var(--warning)" }} />
            <span className="muted">{scan}</span>
          </div>
        </div>
        <OffButton reason={t("previewOff")}>{t("preview")}</OffButton>
      </div>
    </Frame>
  );
}

export function MetricWidget({ data }: { data: MetricWidgetData }) {
  const t = useT(widgetMessages);
  const locale = useLocale();
  const delta = `${data.delta >= 0 ? "+" : "−"}${formatNumber(Math.abs(data.delta), locale)}`;
  return (
    <Frame kind={t("metric")} title={data.title}>
      <div className="row">
        <span className="h1" style={{ fontSize: 40 }}>
          {formatNumber(data.value, locale)}
        </span>
        <Chip tone={data.delta >= 0 ? "ok" : "bad"}>{t("vsLastWeek", { delta })}</Chip>
      </div>
    </Frame>
  );
}

export function StatusWidget({ data }: { data: StatusWidgetData }) {
  const t = useT(widgetMessages);
  return (
    <Frame kind={t("status")} title={data.title}>
      <ul className="col s13" style={{ gap: 6, listStyle: "none", margin: 0, padding: 0 }} aria-label={data.title}>
        {data.items.map((it) => (
          <li key={it.label} className="row">
            <span className="live" aria-hidden="true" style={it.ok ? undefined : { background: "var(--danger)" }} />
            {it.label} · {it.detail}
            {!it.ok && (
              <Link to="/onboarding" className="small" style={{ marginLeft: "auto" }}>
                {t("reconnect")}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </Frame>
  );
}
