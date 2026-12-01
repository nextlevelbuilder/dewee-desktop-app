import { useT } from "../../../runtime";
import type { WidgetData } from "../types";
import { widgetMessages } from "../widget-messages";
import { ApprovalCard } from "./approval-card";
import {
  BoardWidget,
  CalendarWidget,
  ChecklistWidget,
  ColumnsWidget,
  FileWidget,
  FormWidget,
  MetricWidget,
  StatusWidget,
} from "./catalog-widgets";
import { CompareWidget, MiniAppCard, TableWidget } from "./data-widgets";
import { TaskWidget } from "./task-widget";

/**
 * Renders a typed widget. Agents supply structured data only; there is no path for
 * message content to inject markup or script. `catalog` uses the compact catalog
 * labels (TABLE) instead of in-message labels (WIDGET · TABLE).
 */
export function WidgetView({ data, catalog }: { data: WidgetData; catalog?: boolean }) {
  const t = useT(widgetMessages);
  switch (data.kind) {
    case "task":
      return <TaskWidget data={data} />;
    case "approval":
      return <ApprovalCard data={data} />;
    case "compare":
      return <CompareWidget data={data} />;
    case "miniapp":
      return <MiniAppCard data={data} />;
    case "table":
      return catalog ? <TableWidget data={data} label={t("tableKind")} wide /> : <TableWidget data={data} />;
    case "columns":
      return <ColumnsWidget data={data} />;
    case "form":
      return <FormWidget data={data} />;
    case "checklist":
      return <ChecklistWidget data={data} />;
    case "calendar":
      return <CalendarWidget data={data} />;
    case "board":
      return <BoardWidget data={data} />;
    case "file":
      return <FileWidget data={data} />;
    case "metric":
      return <MetricWidget data={data} />;
    case "status":
      return <StatusWidget data={data} />;
  }
}
