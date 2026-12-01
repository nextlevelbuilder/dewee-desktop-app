import { Button, Chip } from "@dewee/ui";
import { type FormEvent, type ReactNode, useId, useMemo, useState } from "react";
import { workMessages } from "../../features/work/messages";
import { useT } from "../../runtime";
import { type FieldError, type FormField, parseFormSchema, validateForm } from "./form-schema";
import { mcpTaskMessages } from "./messages";

/**
 * MCP form rendered from schema data, never from server markup. This is the
 * MCP server asking for input, not a Dewee approval, and says so. With no client
 * method to deliver the answer yet, the demo validates locally and labels the
 * result as a sample.
 */
export function McpForm({ server, title, schema }: { server: string; title: string; schema: unknown }) {
  const t = useT(mcpTaskMessages);
  const tw = useT(workMessages);
  const fields = useMemo(() => parseFormSchema(schema), [schema]);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.name, f.initial])));
  const [errors, setErrors] = useState<Record<string, FieldError>>({});
  const [done, setDone] = useState<"submitted" | "declined" | null>(null);
  const formId = useId();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const found = validateForm(fields, values);
    setErrors(found);
    if (Object.keys(found).length === 0) setDone("submitted");
  };

  return (
    <section aria-label={t("formRegion")} className="widget lift" style={{ maxWidth: "none" }}>
      <div className="whead">
        <span className="trust mcp">{t("formBadge", { server })}</span>
        <b className="grow">{title}</b>
        <span className="small">{t("formNotApproval")}</span>
      </div>
      <form id={formId} onSubmit={submit} noValidate>
        <fieldset
          disabled={done !== null}
          style={{
            border: 0,
            margin: 0,
            padding: 14,
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(200px, 100%), 1fr))",
            gap: 12,
          }}
        >
          <legend className="sr">{title}</legend>
          {fields.map((f) => (
            <Field
              key={f.name}
              field={f}
              value={values[f.name] ?? ""}
              error={errors[f.name]}
              onChange={(v) => setValues((s) => ({ ...s, [f.name]: v }))}
            />
          ))}
        </fieldset>
      </form>
      <div className="wfoot" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
        {done ? (
          <span role="status" className="s13">
            <Chip tone={done === "submitted" ? "ok" : "neutral"}>{done === "submitted" ? t("submitted") : t("declined")}</Chip>{" "}
            <span className="muted">{tw("demoOnly")}</span>
          </span>
        ) : (
          <>
            {Object.keys(errors).length > 0 && (
              <span role="alert" className="small" style={{ color: "var(--danger)", marginRight: "auto" }}>
                {t("fixErrors")}
              </span>
            )}
            <Button variant="ghost" onClick={() => setDone("declined")}>
              {t("decline")}
            </Button>
            <button type="submit" form={formId} className="btn-p">
              {t("submit")}
            </button>
          </>
        )}
      </div>
    </section>
  );
}

function Field({ field, value, error, onChange }: { field: FormField; value: string; error?: FieldError; onChange: (v: string) => void }) {
  const t = useT(mcpTaskMessages);
  const id = useId();
  const errId = `${id}-err`;
  const common = {
    id,
    className: "input",
    "aria-invalid": error ? true : undefined,
    "aria-describedby": error ? errId : undefined,
    required: field.required,
    style: error ? { borderColor: "var(--danger)" } : undefined,
  };
  let control: ReactNode;
  switch (field.kind) {
    case "select":
      control = (
        <select {...common} value={value} onChange={(e) => onChange(e.target.value)}>
          {!field.required && <option value="" />}
          {field.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    case "boolean":
      control = (
        <input
          id={id}
          type="checkbox"
          checked={value === "true"}
          onChange={(e) => onChange(e.target.checked ? "true" : "false")}
          style={{ alignSelf: "flex-start" }}
        />
      );
      break;
    case "unsupported":
      control = <span className="small muted">{t("unsupportedField")}</span>;
      break;
    default:
      control = (
        <input
          {...common}
          type={field.kind === "date" ? "date" : field.kind === "email" ? "email" : field.kind === "text" ? "text" : "number"}
          inputMode={field.kind === "integer" ? "numeric" : field.kind === "number" ? "decimal" : undefined}
          min={field.min}
          max={field.max}
          maxLength={field.maxLength}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      );
  }
  return (
    <div className="field">
      <label htmlFor={id}>
        {field.label}
        {field.required && <span aria-hidden="true"> *</span>}
      </label>
      {control}
      {field.description && <span className="small muted">{field.description}</span>}
      {error && (
        <span id={errId} className="small" style={{ color: "var(--danger)" }}>
          {t(`err.${error.code}`, "limit" in error ? { limit: error.limit } : undefined)}
        </span>
      )}
    </div>
  );
}
