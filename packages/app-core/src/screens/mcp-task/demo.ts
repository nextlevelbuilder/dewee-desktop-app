/**
 * DEMO DATA for the task run view: MCP form, MCP App frame, durable next step,
 * planned steps and the authority summary. No client method serves these yet,
 * so they render only when the runtime is a demo, and only for the sample task.
 */
export const DEMO_MCP_TASK_ID = "demo-t142";

export const DEMO_FORM = {
  server: "sheets-mcp",
  title: "Confirm supplier terms",
  schema: {
    type: "object",
    properties: {
      quantity: { type: "integer", title: "Quantity", minimum: 1, maximum: 5000, default: 500 },
      unitPrice: { type: "number", title: "Unit price (₫)", minimum: 0, default: 285000 },
      deliverBy: { type: "string", format: "date", title: "Deliver by", default: "2026-12-10" },
      payment: {
        type: "string",
        title: "Payment",
        enum: ["net30", "cod", "prepaid"],
        enumNames: ["Net 30", "Cash on delivery", "Prepaid"],
        default: "net30",
      },
    },
    required: ["quantity", "unitPrice", "deliverBy", "payment"],
  },
};

export const DEMO_APP_TITLE = "Supplier price comparison";

export const DEMO_PLANNED_STEPS = [
  { title: "Render PDF", detail: "durable MCP Task" },
  { title: "Approval + send", detail: "Dewee approval" },
];

export const DEMO_NEXT_STEP = "render quote PDF";

export const DEMO_AUTHORITY = {
  canRead: "Kho HCM stock, supplier sheet",
  gated: "Drafts email; sending needs approval",
  budgetPct: 12,
  budgetCapVnd: 200_000,
  room: "ops-đơn-hàng",
};
