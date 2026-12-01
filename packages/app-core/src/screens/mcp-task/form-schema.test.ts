import { describe, expect, it } from "vitest";
import { parseFormSchema, toAnswer, validateField, validateForm } from "./form-schema";

const schema = {
  type: "object",
  properties: {
    quantity: { type: "integer", title: "Quantity", minimum: 1, maximum: 5000, default: 500 },
    price: { type: "number", title: "Unit price", minimum: 0 },
    deliverBy: { type: "string", format: "date", title: "Deliver by" },
    payment: { type: "string", enum: ["net30", "cod"], enumNames: ["Net 30", "Cash on delivery"], default: "net30" },
    note: { type: "string", maxLength: 5 },
    rush: { type: "boolean", title: "Rush" },
    attachment: { type: "object", title: "File" },
  },
  required: ["quantity", "price", "deliverBy", "attachment"],
};

describe("form schema", () => {
  const fields = parseFormSchema(schema);

  it("maps known keywords and flags unsupported field types", () => {
    expect(fields.map((f) => f.kind)).toEqual(["integer", "number", "date", "select", "text", "boolean", "unsupported"]);
    expect(fields[0]).toMatchObject({ label: "Quantity", required: true, min: 1, max: 5000, initial: "500" });
    expect(fields[3]?.options).toEqual([
      { value: "net30", label: "Net 30" },
      { value: "cod", label: "Cash on delivery" },
    ]);
    expect(fields[4]?.label).toBe("note");
  });

  it("returns no fields for a malformed schema", () => {
    expect(parseFormSchema(null)).toEqual([]);
    expect(parseFormSchema({ properties: [1, 2] })).toEqual([]);
  });

  it("validates each kind", () => {
    const [qty, price, date, pay, note, rush] = fields;
    expect(validateField(qty!, "")).toEqual({ code: "required" });
    expect(validateField(qty!, "2.5")).toEqual({ code: "integer" });
    expect(validateField(qty!, "0")).toEqual({ code: "min", limit: 1 });
    expect(validateField(qty!, "6000")).toEqual({ code: "max", limit: 5000 });
    expect(validateField(price!, "abc")).toEqual({ code: "number" });
    expect(validateField(date!, "10/12/2026")).toEqual({ code: "date" });
    expect(validateField(date!, "2026-12-10")).toBeNull();
    expect(validateField(pay!, "barter")).toEqual({ code: "option" });
    expect(validateField(note!, "too long")).toEqual({ code: "maxLength", limit: 5 });
    expect(validateField(note!, "")).toBeNull();
    expect(validateField(rush!, "false")).toBeNull();
  });

  it("blocks submit on a required unsupported field and builds a typed answer", () => {
    const values = { quantity: "500", price: "285000", deliverBy: "2026-12-10", payment: "net30", rush: "true" };
    expect(Object.keys(validateForm(fields, values))).toEqual(["attachment"]);
    expect(toAnswer(fields, values)).toEqual({ quantity: 500, price: 285000, deliverBy: "2026-12-10", payment: "net30", rush: true });
  });
});
