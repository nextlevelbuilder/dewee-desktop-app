/**
 * Structured form rendering for MCP form requests. The schema is the restricted
 * flat JSON Schema MCP uses for form input (string, number, integer, boolean,
 * enum), treated as untrusted data: only known keywords are read, and fields of
 * any other type are reported as unsupported instead of being guessed at.
 */

export type FieldKind = "text" | "date" | "email" | "number" | "integer" | "boolean" | "select" | "unsupported";

export interface FormField {
  name: string;
  label: string;
  description?: string;
  kind: FieldKind;
  required: boolean;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  options?: { value: string; label: string }[];
  initial: string;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const finite = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const text = (v: unknown) => (typeof v === "string" ? v : undefined);

function kindOf(p: Rec): FieldKind {
  if (Array.isArray(p.enum) && p.enum.every((e) => typeof e === "string")) return "select";
  switch (p.type) {
    case "string":
      return p.format === "date" ? "date" : p.format === "email" ? "email" : "text";
    case "number":
      return "number";
    case "integer":
      return "integer";
    case "boolean":
      return "boolean";
    default:
      return "unsupported";
  }
}

export function parseFormSchema(schema: unknown): FormField[] {
  const props = rec(rec(schema)?.properties);
  if (!props) return [];
  const required = new Set((rec(schema)?.required as unknown[] | undefined)?.filter((r): r is string => typeof r === "string") ?? []);
  return Object.entries(props).flatMap(([name, raw]): FormField[] => {
    const p = rec(raw);
    if (!p) return [];
    const kind = kindOf(p);
    const values = kind === "select" ? (p.enum as string[]) : [];
    const names = Array.isArray(p.enumNames) ? p.enumNames : [];
    const def = p.default;
    return [
      {
        name,
        label: text(p.title) ?? name,
        description: text(p.description),
        kind,
        required: required.has(name),
        min: finite(p.minimum),
        max: finite(p.maximum),
        minLength: finite(p.minLength),
        maxLength: finite(p.maxLength),
        options: values.map((v, i) => ({ value: v, label: typeof names[i] === "string" ? (names[i] as string) : v })),
        initial: typeof def === "string" || typeof def === "number" || typeof def === "boolean" ? String(def) : "",
      },
    ];
  });
}

export type FieldError =
  | { code: "required" }
  | { code: "number" }
  | { code: "integer" }
  | { code: "min"; limit: number }
  | { code: "max"; limit: number }
  | { code: "minLength"; limit: number }
  | { code: "maxLength"; limit: number }
  | { code: "date" }
  | { code: "email" }
  | { code: "option" }
  | { code: "unsupported" };

export function validateField(f: FormField, raw: string): FieldError | null {
  const v = raw.trim();
  if (f.kind === "unsupported") return f.required ? { code: "unsupported" } : null;
  if (v === "") return f.required ? { code: "required" } : null;
  switch (f.kind) {
    case "boolean":
      return v === "true" || v === "false" ? null : { code: "option" };
    case "number":
    case "integer": {
      const n = Number(v);
      if (!Number.isFinite(n)) return { code: "number" };
      if (f.kind === "integer" && !Number.isInteger(n)) return { code: "integer" };
      if (f.min !== undefined && n < f.min) return { code: "min", limit: f.min };
      if (f.max !== undefined && n > f.max) return { code: "max", limit: f.max };
      return null;
    }
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? null : { code: "date" };
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : { code: "email" };
    case "select":
      return f.options?.some((o) => o.value === v) ? null : { code: "option" };
    default:
      if (f.minLength !== undefined && v.length < f.minLength) return { code: "minLength", limit: f.minLength };
      if (f.maxLength !== undefined && v.length > f.maxLength) return { code: "maxLength", limit: f.maxLength };
      return null;
  }
}

export function validateForm(fields: FormField[], values: Record<string, string>): Record<string, FieldError> {
  const errors: Record<string, FieldError> = {};
  for (const f of fields) {
    const e = validateField(f, values[f.name] ?? "");
    if (e) errors[f.name] = e;
  }
  return errors;
}

/** Typed answer content for a form response, built only from validated values. */
export function toAnswer(fields: FormField[], values: Record<string, string>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const f of fields) {
    const v = (values[f.name] ?? "").trim();
    if (v === "" || f.kind === "unsupported") continue;
    out[f.name] = f.kind === "number" || f.kind === "integer" ? Number(v) : f.kind === "boolean" ? v === "true" : v;
  }
  return out;
}
