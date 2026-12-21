/**
 * Dewee core catalog v1 for lane-3 compositions: the manifest types, the rules compiled into
 * this build, the manifest validator, the composition refusals and catalog acceptance. The
 * contract is `contracts/core-catalog/` (README, JSON Schemas and shared vectors); the Gateway
 * compiles from the same pinned definition, so both refuse the same compositions with the
 * same code.
 *
 * Fixed on dewee#3419: the A2UI 1.0 messages and the effect functions `toolCall`, `dataSet`,
 * `navOpen` and `mediaPlay`, each `requiresUserActivation`. A2UI@9319ced spells the caller
 * rule `allowedCallers: "rendererOnly"`. Every other name here (manifest fields, property
 * and argument types, refusal reasons) is a proposal.
 *
 * Nothing renders from this module: it is contract, validator and guard only.
 */
import { type KeySlot, type SignatureDenial, verifySignedEnvelope } from "./core-catalog-signature";
import { parseStrictJson, type StrictJsonError } from "./strict-json";

export const CATALOG_MANIFEST_VERSION = 1;
export const A2UI_PROTOCOL_VERSION = "1.0";

/** How a component property may be written in a composition. */
export type PropertyType =
  /** A literal string only. */
  | "literalString"
  /** A literal string, a direct `{"@path"}` binding, or a call to a pure catalog function. */
  | "dynamicString"
  /** One literal of the property's `values`: semantic variants, never free styling. */
  | "variant"
  /** A literal list of `{label, value}` strings. A binding or call is refused (literal-only options). */
  | "options"
  /** A static list of component ids, or an A2UI template `{componentId, path}`. */
  | "children"
  /** A direct `{"@path"}` binding only. */
  | "binding"
  /** An A2UI action. Only an actionable component may declare one. */
  | "action";

/** How a function argument may be written. */
export type ArgumentType =
  /** A literal string only (a `formatString` template, a `regex` pattern, a tool name or digest). */
  | "literalString"
  /** A literal string, a direct binding, or a call to a pure catalog function. */
  | "dynamicString"
  /** A literal or a direct `{"@path"}` binding, never an expression (effect arguments). */
  | "value"
  /** An object whose values are each a `value`. */
  | "valueMap";

export const PROPERTY_TYPES: readonly PropertyType[] = [
  "literalString",
  "dynamicString",
  "variant",
  "options",
  "children",
  "binding",
  "action",
];
export const ARGUMENT_TYPES: readonly ArgumentType[] = ["literalString", "dynamicString", "value", "valueMap"];

export interface PropertyDefinition {
  type: PropertyType;
  required: boolean;
  /** The allowed literals of a `variant` property. */
  values?: readonly string[];
}

export interface ComponentDefinition {
  /** Whether the component can trigger an action. Only actionable components may declare an `action` property. */
  actionable: boolean;
  properties: ReadonlyMap<string, PropertyDefinition>;
}

export type FunctionKind = "effect" | "pure";
export type FunctionReturnType = "string" | "number" | "boolean" | "array" | "object" | "validationResult" | "any" | "void";
export const FUNCTION_RETURN_TYPES: readonly FunctionReturnType[] = [
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "validationResult",
  "any",
  "void",
];

export interface ArgumentDefinition {
  type: ArgumentType;
  required: boolean;
}

export interface FunctionDefinition {
  kind: FunctionKind;
  returnType: FunctionReturnType;
  /** A2UI 1.0's caller rule. Agent and renderer function calls are off in both directions in v1, so it is always `rendererOnly`. */
  allowedCallers: "rendererOnly";
  requiresUserActivation: boolean;
  args: ReadonlyMap<string, ArgumentDefinition>;
}

/** A validated catalog. Lookups go through maps, so a name such as `__proto__` never reaches a prototype. */
export interface CoreCatalog {
  catalogId: string;
  version: number;
  /** A test catalog: accepted only where the test catalog is explicitly enabled. */
  test: boolean;
  components: ReadonlyMap<string, ComponentDefinition>;
  functions: ReadonlyMap<string, FunctionDefinition>;
}

/** What a composition pins: the catalog id and the digest of its signed bytes. */
export interface CatalogPin {
  catalogId: string;
  digest: string;
}

// ---------------------------------------------------------------------------------------
// Rules compiled into this build (B6). Catalog JSON read at runtime never changes them; a
// definition that disagrees is refused at load.
// ---------------------------------------------------------------------------------------

export type EffectFunctionName = "toolCall" | "dataSet" | "navOpen" | "mediaPlay";

export interface EffectFunctionRule {
  allowedCallers: "rendererOnly";
  requiresUserActivation: true;
  /** Callable only from `action.functionCall` on an actionable component. */
  actionableOnly: true;
}

const EFFECT_RULE: EffectFunctionRule = Object.freeze({
  allowedCallers: "rendererOnly",
  requiresUserActivation: true,
  actionableOnly: true,
});

export const EFFECT_FUNCTION_RULES: Readonly<Record<EffectFunctionName, EffectFunctionRule>> = Object.freeze({
  toolCall: EFFECT_RULE,
  dataSet: EFFECT_RULE,
  navOpen: EFFECT_RULE,
  mediaPlay: EFFECT_RULE,
});

type ArgumentSignature = Readonly<Record<string, ArgumentDefinition>>;
const literalArg = (required: boolean): ArgumentDefinition => Object.freeze({ type: "literalString", required });
const valueArg = (required: boolean): ArgumentDefinition => Object.freeze({ type: "value", required });
const dynamicArg = (required: boolean): ArgumentDefinition => Object.freeze({ type: "dynamicString", required });

/**
 * The argument signatures of the functions this build implements in code. A catalog
 * definition of one of them must match exactly, so a signed catalog can never loosen a
 * literal-only argument (the `formatString` template, the `regex` pattern, the `toolCall`
 * name and digest, the `dataSet` target path) into a binding or an expression.
 */
export const HOST_FUNCTION_SIGNATURES: Readonly<Record<string, ArgumentSignature>> = Object.freeze({
  toolCall: Object.freeze({
    name: literalArg(true),
    digest: literalArg(true),
    arguments: Object.freeze({ type: "valueMap", required: false }),
  }),
  dataSet: Object.freeze({ path: literalArg(true), value: valueArg(true) }),
  navOpen: Object.freeze({ ref: valueArg(false), url: valueArg(false) }),
  mediaPlay: Object.freeze({ mediaRef: valueArg(true) }),
  formatString: Object.freeze({ value: literalArg(true) }),
  regex: Object.freeze({ value: dynamicArg(true), pattern: literalArg(true) }),
  equals: Object.freeze({ left: dynamicArg(true), right: dynamicArg(true) }),
});

/** The pure functions this build implements. A declared function outside this set is refused at compile, never routed to the agent. */
export const HOST_PURE_FUNCTIONS: ReadonlySet<string> = new Set(
  Object.keys(HOST_FUNCTION_SIGNATURES).filter((name) => !Object.hasOwn(EFFECT_FUNCTION_RULES, name)),
);

/** The only components whose controls can trigger an action. A catalog may mark no other component actionable. */
export const ACTIONABLE_COMPONENTS: ReadonlySet<string> = new Set(["Button"]);

/**
 * Component properties that must be literal option lists, so a picked value is never
 * data-derived (literal-only picker options). A catalog may not give them another type.
 */
export const LITERAL_OPTION_PROPERTIES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ChoicePicker: Object.freeze(["options"]),
  Table: Object.freeze(["columns"]),
});

/**
 * Media stays refused until the attachment pipeline (dewee#3234) is deployed: the compiler
 * refuses the media widget and `mediaPlay` with `media_unavailable`.
 */
export const MEDIA_AVAILABLE = false;
const MEDIA_COMPONENTS: ReadonlySet<string> = new Set(["Media"]);
const MEDIA_FUNCTIONS: ReadonlySet<string> = new Set(["mediaPlay"]);

/** Nesting limit for function calls inside bindings (proposal; final value from staging). */
export const MAX_EXPRESSION_DEPTH = 4;

function isEffectFunctionName(name: string): name is EffectFunctionName {
  return Object.hasOwn(EFFECT_FUNCTION_RULES, name);
}

// ---------------------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------------------

export type ManifestDenialCode = "manifest_malformed" | "manifest_version_unsupported" | "rule_mismatch";

export interface ManifestDenial {
  code: ManifestDenialCode;
  /** JSON Pointer to the offending manifest field. */
  path: string;
}

export type ManifestResult = { ok: true; catalog: CoreCatalog } | { ok: false; denial: ManifestDenial };

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CATALOG_ID = /^[\x21-\x7e]{1,200}$/;
const RESERVED_PROPERTY_NAMES: ReadonlySet<string> = new Set(["id", "component"]);

class ManifestError extends Error {
  constructor(
    readonly code: ManifestDenialCode,
    readonly path: string,
  ) {
    super(code);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Escapes one JSON Pointer reference token. */
function token(segment: string | number): string {
  return String(segment).replaceAll("~", "~0").replaceAll("/", "~1");
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ManifestError("manifest_malformed", `${path}/${token(key)}`);
  }
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ManifestError("manifest_malformed", path);
  return value;
}

function optionalBoolean(value: unknown, path: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new ManifestError("manifest_malformed", path);
  return value;
}

function parseProperty(raw: unknown, path: string): PropertyDefinition {
  const property = record(raw, path);
  onlyKeys(property, ["type", "required", "values"], path);
  const type = property.type;
  if (typeof type !== "string" || !(PROPERTY_TYPES as readonly string[]).includes(type))
    throw new ManifestError("manifest_malformed", `${path}/type`);
  const required = optionalBoolean(property.required, `${path}/required`);
  if (type !== "variant") {
    if (property.values !== undefined) throw new ManifestError("manifest_malformed", `${path}/values`);
    return { type: type as PropertyType, required };
  }
  const values = property.values;
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    values.some((v) => typeof v !== "string" || !NAME.test(v)) ||
    new Set(values).size !== values.length
  ) {
    throw new ManifestError("manifest_malformed", `${path}/values`);
  }
  return { type: "variant", required, values: Object.freeze([...(values as string[])]) };
}

function parseComponent(name: string, raw: unknown, path: string): ComponentDefinition {
  const component = record(raw, path);
  onlyKeys(component, ["actionable", "properties"], path);
  if (typeof component.actionable !== "boolean") throw new ManifestError("manifest_malformed", `${path}/actionable`);
  // Which components are actionable is compiled into the build (B6).
  if (component.actionable !== ACTIONABLE_COMPONENTS.has(name)) throw new ManifestError("rule_mismatch", `${path}/actionable`);
  const literalOptions = Object.hasOwn(LITERAL_OPTION_PROPERTIES, name) ? LITERAL_OPTION_PROPERTIES[name] : undefined;
  const properties = new Map<string, PropertyDefinition>();
  for (const [key, value] of Object.entries(record(component.properties, `${path}/properties`))) {
    const at = `${path}/properties/${token(key)}`;
    if (!NAME.test(key) || RESERVED_PROPERTY_NAMES.has(key)) throw new ManifestError("manifest_malformed", at);
    const property = parseProperty(value, at);
    // An action on a passive component would let an effect run from a control the rules do not treat as actionable.
    if (property.type === "action" && !component.actionable) throw new ManifestError("rule_mismatch", `${at}/type`);
    if (literalOptions?.includes(key) && property.type !== "options") throw new ManifestError("rule_mismatch", `${at}/type`);
    properties.set(key, Object.freeze(property));
  }
  if (name === "Surface") throw new ManifestError("manifest_malformed", path);
  return Object.freeze({ actionable: component.actionable, properties });
}

function parseFunction(name: string, raw: unknown, path: string): FunctionDefinition {
  const fn = record(raw, path);
  onlyKeys(fn, ["kind", "returnType", "allowedCallers", "requiresUserActivation", "args"], path);
  const { kind, returnType, allowedCallers, requiresUserActivation } = fn;
  if (kind !== "effect" && kind !== "pure") throw new ManifestError("manifest_malformed", `${path}/kind`);
  if (typeof returnType !== "string" || !(FUNCTION_RETURN_TYPES as readonly string[]).includes(returnType)) {
    throw new ManifestError("manifest_malformed", `${path}/returnType`);
  }
  if (typeof allowedCallers !== "string") throw new ManifestError("manifest_malformed", `${path}/allowedCallers`);
  if (typeof requiresUserActivation !== "boolean") throw new ManifestError("manifest_malformed", `${path}/requiresUserActivation`);

  // Compiled rules win over the definition (B6).
  if (allowedCallers !== "rendererOnly") throw new ManifestError("rule_mismatch", `${path}/allowedCallers`);
  if (isEffectFunctionName(name)) {
    const rule = EFFECT_FUNCTION_RULES[name];
    if (kind !== "effect") throw new ManifestError("rule_mismatch", `${path}/kind`);
    if (requiresUserActivation !== rule.requiresUserActivation) throw new ManifestError("rule_mismatch", `${path}/requiresUserActivation`);
  } else {
    // This build can dispatch no other effect, and a pure function runs in passive bindings without a gesture.
    if (kind !== "pure") throw new ManifestError("rule_mismatch", `${path}/kind`);
    if (requiresUserActivation) throw new ManifestError("rule_mismatch", `${path}/requiresUserActivation`);
  }

  const args = new Map<string, ArgumentDefinition>();
  for (const [key, value] of Object.entries(record(fn.args, `${path}/args`))) {
    const at = `${path}/args/${token(key)}`;
    if (!NAME.test(key)) throw new ManifestError("manifest_malformed", at);
    const arg = record(value, at);
    onlyKeys(arg, ["type", "required"], at);
    const type = arg.type;
    if (typeof type !== "string" || !(ARGUMENT_TYPES as readonly string[]).includes(type))
      throw new ManifestError("manifest_malformed", `${at}/type`);
    args.set(key, Object.freeze({ type: type as ArgumentType, required: optionalBoolean(arg.required, `${at}/required`) }));
  }
  if (Object.hasOwn(HOST_FUNCTION_SIGNATURES, name)) checkSignature(HOST_FUNCTION_SIGNATURES[name]!, args, `${path}/args`);
  return Object.freeze({
    kind,
    returnType: returnType as FunctionReturnType,
    allowedCallers: "rendererOnly",
    requiresUserActivation,
    args,
  });
}

/** A definition of a function this build implements must declare exactly its compiled arguments. */
function checkSignature(signature: ArgumentSignature, args: ReadonlyMap<string, ArgumentDefinition>, path: string): void {
  for (const [key, expected] of Object.entries(signature)) {
    const declared = args.get(key);
    const at = `${path}/${token(key)}`;
    if (!declared) throw new ManifestError("rule_mismatch", at);
    if (declared.type !== expected.type) throw new ManifestError("rule_mismatch", `${at}/type`);
    if (declared.required !== expected.required) throw new ManifestError("rule_mismatch", `${at}/required`);
  }
  for (const key of args.keys()) if (!Object.hasOwn(signature, key)) throw new ManifestError("rule_mismatch", `${path}/${token(key)}`);
}

/** Validates a parsed catalog manifest against the v1 schema and the rules compiled into this build. */
export function validateCatalogManifest(raw: unknown): ManifestResult {
  try {
    const manifest = record(raw, "");
    onlyKeys(manifest, ["manifestVersion", "catalogId", "version", "protocolVersion", "test", "title", "components", "functions"], "");
    if (manifest.manifestVersion !== CATALOG_MANIFEST_VERSION) {
      throw new ManifestError(
        typeof manifest.manifestVersion === "number" ? "manifest_version_unsupported" : "manifest_malformed",
        "/manifestVersion",
      );
    }
    const { catalogId, version, protocolVersion, title } = manifest;
    if (typeof catalogId !== "string" || !CATALOG_ID.test(catalogId)) throw new ManifestError("manifest_malformed", "/catalogId");
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)
      throw new ManifestError("manifest_malformed", "/version");
    if (protocolVersion !== A2UI_PROTOCOL_VERSION) throw new ManifestError("manifest_version_unsupported", "/protocolVersion");
    if (title !== undefined && (typeof title !== "string" || [...title].length > 200))
      throw new ManifestError("manifest_malformed", "/title");
    const test = optionalBoolean(manifest.test, "/test");

    const components = new Map<string, ComponentDefinition>();
    for (const [name, value] of Object.entries(record(manifest.components, "/components"))) {
      const at = `/components/${token(name)}`;
      if (!NAME.test(name)) throw new ManifestError("manifest_malformed", at);
      components.set(name, parseComponent(name, value, at));
    }
    const functions = new Map<string, FunctionDefinition>();
    for (const [name, value] of Object.entries(record(manifest.functions, "/functions"))) {
      const at = `/functions/${token(name)}`;
      if (!NAME.test(name)) throw new ManifestError("manifest_malformed", at);
      functions.set(name, parseFunction(name, value, at));
    }
    return { ok: true, catalog: Object.freeze({ catalogId, version, test, components, functions }) };
  } catch (error) {
    if (error instanceof ManifestError) return { ok: false, denial: { code: error.code, path: error.path } };
    throw error;
  }
}

// ---------------------------------------------------------------------------------------
// Catalog acceptance
// ---------------------------------------------------------------------------------------

/** A signed payload that is not strict I-JSON (see `strict-json.ts`). */
export interface PayloadDenial {
  code: "payload_malformed";
  reason: StrictJsonError;
}

export type CatalogDenial = SignatureDenial | PayloadDenial | ManifestDenial | { code: "test_catalog_refused" };

export type CatalogAcceptance = { ok: true; catalog: CoreCatalog; pin: CatalogPin } | { ok: false; denial: CatalogDenial };

export interface CatalogAcceptOptions {
  /** The catalog key this build trusts (`catalogKeyForChannel`, or the test fixture's key). */
  catalogKey: KeySlot;
  /** True only where the test catalog is explicitly enabled; a catalog marked `test` is refused otherwise. */
  allowTestCatalog: boolean;
}

/**
 * Verifies a signed catalog with purpose `catalog` against the build's catalog key, then
 * validates it against the compiled rules. The pin allowlist, minimum version and denylist
 * checks are not part of this function yet. Never throws.
 */
export async function acceptCatalog(envelope: unknown, options: CatalogAcceptOptions): Promise<CatalogAcceptance> {
  const given: Partial<CatalogAcceptOptions> = isRecord(options) ? options : {};
  // A missing key is an unpinned key, never an exception (`verifySignedEnvelope` reads it fail-closed).
  const verified = await verifySignedEnvelope(envelope, "catalog", { catalog: given.catalogKey as KeySlot });
  if (!verified.ok) return verified;
  const parsed = parseStrictJson(verified.payload);
  if (!parsed.ok) return { ok: false, denial: { code: "payload_malformed", reason: parsed.error } };
  const result = validateCatalogManifest(parsed.value);
  if (!result.ok) return result;
  if (result.catalog.test && given.allowTestCatalog !== true) return { ok: false, denial: { code: "test_catalog_refused" } };
  return { ok: true, catalog: result.catalog, pin: { catalogId: result.catalog.catalogId, digest: verified.digest } };
}

// ---------------------------------------------------------------------------------------
// Composition refusals
// ---------------------------------------------------------------------------------------

/** Why a composition fails compile (proposals). The wire code is A2UI's `VALIDATION_FAILED`. */
export type CompileRefusalReason =
  | "malformed"
  | "unknown_property"
  | "missing_property"
  | "send_data_model"
  | "function_call_message"
  | "unknown_component"
  | "unknown_function"
  | "function_not_implemented"
  | "media_unavailable"
  | "effect_outside_action"
  | "options_not_literal"
  | "literal_required"
  | "expression_in_effect_argument"
  | "user_message"
  | "catalog_mismatch"
  | "limit_exceeded";

export interface CompileRefusal {
  code: "VALIDATION_FAILED";
  reason: CompileRefusalReason;
  /** JSON Pointer into the message. No free text: refusals carry only code, reason and path. */
  path: string;
}

export type CompileResult = { ok: true } | { ok: false; error: CompileRefusal };

class RefusalError extends Error {
  constructor(
    readonly reason: CompileRefusalReason,
    readonly path: string,
  ) {
    super(reason);
  }
}

const MESSAGE_KINDS = ["createSurface", "updateComponents", "updateDataModel", "deleteSurface"] as const;
const FUNCTION_CALL_MESSAGES: ReadonlySet<string> = new Set(["callRendererFunction", "callAgentFunction", "agentFunctionResponse"]);
const COMMON_COMPONENT_KEYS: ReadonlySet<string> = new Set(["id", "component", "@catalogId", "@accessibility", "@metadata"]);
const ACCESSIBILITY_LIVE: ReadonlySet<string> = new Set(["off", "polite", "assertive"]);

function refuse(reason: CompileRefusalReason, path: string): never {
  throw new RefusalError(reason, path);
}

function onlyMessageKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) refuse("unknown_property", `${path}/${token(key)}`);
}

function isBinding(value: unknown): value is { "@path": string } {
  return isRecord(value) && Object.keys(value).length === 1 && typeof value["@path"] === "string";
}

function isCall(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.hasOwn(value, "@call");
}

/** A JSON literal with no `@`-prefixed key anywhere (A2UI treats such keys as bindings or calls). */
function checkLiteral(value: unknown, path: string, reason: CompileRefusalReason, depth = 0): void {
  if (depth > 16) refuse("limit_exceeded", path);
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) refuse("malformed", path);
    return;
  }
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) checkLiteral(item, `${path}/${i}`, reason, depth + 1);
    return;
  }
  if (!isRecord(value)) refuse("malformed", path);
  for (const [key, item] of Object.entries(value)) {
    if (key.startsWith("@")) refuse(reason, `${path}/${token(key)}`);
    checkLiteral(item, `${path}/${token(key)}`, reason, depth + 1);
  }
}

type CallSite = "action" | "binding";

class CompositionCompiler {
  constructor(private readonly catalog: CoreCatalog) {}

  message(raw: unknown): void {
    const message = isRecord(raw) ? raw : refuse("malformed", "");
    for (const key of Object.keys(message)) if (FUNCTION_CALL_MESSAGES.has(key)) refuse("function_call_message", `/${token(key)}`);
    if (message.version !== A2UI_PROTOCOL_VERSION) refuse("malformed", "/version");
    const kinds = MESSAGE_KINDS.filter((kind) => Object.hasOwn(message, kind));
    if (kinds.length !== 1) refuse("malformed", "");
    const kind = kinds[0]!;
    onlyMessageKeys(message, ["version", kind], "");
    const body = isRecord(message[kind]) ? (message[kind] as Record<string, unknown>) : refuse("malformed", `/${kind}`);
    const at = `/${kind}`;
    if (typeof body.surfaceId !== "string" || body.surfaceId === "") refuse("missing_property", `${at}/surfaceId`);
    switch (kind) {
      case "createSurface":
        // Rejected whenever present, even `false`: it can never be consented to (B1).
        if (Object.hasOwn(body, "sendDataModel")) refuse("send_data_model", `${at}/sendDataModel`);
        onlyMessageKeys(body, ["surfaceId", "catalogId", "components", "dataModel", "metadata"], at);
        if (body.catalogId !== undefined && body.catalogId !== this.catalog.catalogId) refuse("catalog_mismatch", `${at}/catalogId`);
        if (body.dataModel !== undefined && !isRecord(body.dataModel)) refuse("malformed", `${at}/dataModel`);
        if (body.metadata !== undefined) this.metadata(body.metadata, `${at}/metadata`);
        if (body.components !== undefined) this.components(body.components, `${at}/components`);
        return;
      case "updateComponents":
        onlyMessageKeys(body, ["surfaceId", "components"], at);
        if (body.components === undefined) refuse("missing_property", `${at}/components`);
        this.components(body.components, `${at}/components`);
        return;
      case "updateDataModel":
        onlyMessageKeys(body, ["surfaceId", "path", "value"], at);
        if (!Object.hasOwn(body, "value")) refuse("missing_property", `${at}/value`);
        if (body.path !== undefined && typeof body.path !== "string") refuse("malformed", `${at}/path`);
        return;
      case "deleteSurface":
        onlyMessageKeys(body, ["surfaceId"], at);
        return;
    }
  }

  private components(raw: unknown, path: string): void {
    if (!Array.isArray(raw) || raw.length === 0) refuse("malformed", path);
    for (const [i, component] of raw.entries()) this.component(component, `${path}/${i}`);
  }

  private component(raw: unknown, path: string): void {
    const node = isRecord(raw) ? raw : refuse("malformed", path);
    if (typeof node.id !== "string" || node.id === "") refuse("missing_property", `${path}/id`);
    if (typeof node.component !== "string") refuse("missing_property", `${path}/component`);
    if (Object.hasOwn(node, "@catalogId") && node["@catalogId"] !== this.catalog.catalogId)
      refuse("catalog_mismatch", `${path}/@catalogId`);
    const definition = this.catalog.components.get(node.component);
    if (!definition) refuse("unknown_component", `${path}/component`);
    if (!MEDIA_AVAILABLE && MEDIA_COMPONENTS.has(node.component)) refuse("media_unavailable", `${path}/component`);

    for (const key of Object.keys(node)) {
      if (!COMMON_COMPONENT_KEYS.has(key) && !definition.properties.has(key)) refuse("unknown_property", `${path}/${token(key)}`);
    }
    if (node["@accessibility"] !== undefined) this.accessibility(node["@accessibility"], `${path}/@accessibility`);
    if (node["@metadata"] !== undefined) this.metadata(node["@metadata"], `${path}/@metadata`);
    for (const [name, property] of definition.properties) {
      const at = `${path}/${token(name)}`;
      if (!Object.hasOwn(node, name)) {
        if (property.required) refuse("missing_property", at);
        continue;
      }
      this.property(property, node[name], at);
    }
  }

  /** A2UI metadata: only `extensions`, an object. */
  private metadata(raw: unknown, path: string): void {
    const metadata = isRecord(raw) ? raw : refuse("malformed", path);
    onlyMessageKeys(metadata, ["extensions"], path);
    if (metadata.extensions !== undefined && !isRecord(metadata.extensions)) refuse("malformed", `${path}/extensions`);
  }

  private accessibility(raw: unknown, path: string): void {
    const attributes = isRecord(raw) ? raw : refuse("malformed", path);
    onlyMessageKeys(attributes, ["label", "description", "live", "hidden"], path);
    if (attributes.label !== undefined) this.dynamic(attributes.label, `${path}/label`, 0);
    if (attributes.description !== undefined) this.dynamic(attributes.description, `${path}/description`, 0);
    // A2UI types `hidden` as a DynamicBoolean: a boolean, a binding or a call, never a string.
    if (attributes.hidden !== undefined && typeof attributes.hidden !== "boolean") {
      if (typeof attributes.hidden === "string") refuse("malformed", `${path}/hidden`);
      this.dynamic(attributes.hidden, `${path}/hidden`, 0);
    }
    if (attributes.live !== undefined && (typeof attributes.live !== "string" || !ACCESSIBILITY_LIVE.has(attributes.live))) {
      refuse("malformed", `${path}/live`);
    }
  }

  private property(definition: PropertyDefinition, value: unknown, path: string): void {
    switch (definition.type) {
      case "literalString":
        if (typeof value !== "string") refuse("literal_required", path);
        return;
      case "dynamicString":
        if (typeof value !== "string") this.dynamic(value, path, 0);
        return;
      case "variant":
        if (typeof value !== "string" || !definition.values?.includes(value))
          refuse(typeof value === "string" ? "malformed" : "literal_required", path);
        return;
      case "options":
        this.options(value, path);
        return;
      case "children":
        this.children(value, path);
        return;
      case "binding":
        if (!isBinding(value)) refuse("malformed", path);
        return;
      case "action":
        this.action(value, path);
        return;
    }
  }

  /** Option lists are literals only: no binding or call anywhere, so a picked value is never data-derived. */
  private options(value: unknown, path: string): void {
    if (!Array.isArray(value)) refuse("options_not_literal", path);
    value.forEach((option, i) => {
      const at = `${path}/${i}`;
      if (!isRecord(option) || typeof option.label !== "string" || typeof option.value !== "string" || Object.keys(option).length !== 2) {
        refuse("options_not_literal", at);
      }
    });
  }

  private children(value: unknown, path: string): void {
    if (Array.isArray(value)) {
      value.forEach((child, i) => {
        if (typeof child !== "string" || child === "") refuse("malformed", `${path}/${i}`);
      });
      return;
    }
    const template = isRecord(value) ? value : refuse("malformed", path);
    onlyMessageKeys(template, ["componentId", "path"], path);
    if (typeof template.componentId !== "string" || typeof template.path !== "string") refuse("malformed", path);
  }

  private action(raw: unknown, path: string): void {
    const action = isRecord(raw) ? raw : refuse("malformed", path);
    if (Object.keys(action).length !== 1) refuse("malformed", path);
    if (Object.hasOwn(action, "functionCall")) {
      this.call(action.functionCall, `${path}/functionCall`, "action", 0);
      return;
    }
    const event = isRecord(action.event) ? action.event : refuse("malformed", path);
    const at = `${path}/event`;
    // The Gateway writes the action line itself; a composition never supplies one (B3).
    if (Object.hasOwn(event, "userMessage")) refuse("user_message", `${at}/userMessage`);
    onlyMessageKeys(event, ["name", "context"], at);
    if (typeof event.name !== "string" || event.name === "") refuse("missing_property", `${at}/name`);
    if (event.context !== undefined) this.valueMap(event.context, `${at}/context`);
  }

  /** A literal string, a direct binding or a pure function call. */
  private dynamic(value: unknown, path: string, depth: number): void {
    if (typeof value === "string" || isBinding(value)) return;
    if (isCall(value)) {
      this.call(value, path, "binding", depth);
      return;
    }
    refuse("malformed", path);
  }

  /** A literal or a direct binding, never an expression. */
  private value(value: unknown, path: string): void {
    if (isBinding(value)) return;
    if (isCall(value)) refuse("expression_in_effect_argument", path);
    checkLiteral(value, path, "expression_in_effect_argument");
  }

  private valueMap(raw: unknown, path: string): void {
    const map = isRecord(raw) ? raw : refuse("malformed", path);
    for (const [key, item] of Object.entries(map)) {
      // A map written as `{"@call": …}` or `{"@path": …}` is an expression or a whole-object binding, never a literal map.
      if (key.startsWith("@")) refuse("expression_in_effect_argument", `${path}/${token(key)}`);
      this.value(item, `${path}/${token(key)}`);
    }
  }

  private call(raw: unknown, path: string, site: CallSite, depth: number): void {
    if (depth >= MAX_EXPRESSION_DEPTH) refuse("limit_exceeded", path);
    const call = isRecord(raw) ? raw : refuse("malformed", path);
    onlyMessageKeys(call, ["@call", "args", "catalogId"], path);
    const name = call["@call"];
    if (typeof name !== "string") refuse("malformed", `${path}/@call`);
    if (Object.hasOwn(call, "catalogId") && call.catalogId !== this.catalog.catalogId) refuse("catalog_mismatch", `${path}/catalogId`);
    const definition = this.catalog.functions.get(name);
    if (!definition) refuse("unknown_function", `${path}/@call`);
    if (definition.kind === "effect" && site !== "action") refuse("effect_outside_action", `${path}/@call`);
    if (!MEDIA_AVAILABLE && MEDIA_FUNCTIONS.has(name)) refuse("media_unavailable", `${path}/@call`);
    // No fallback to the agent: a function this build does not implement never runs (B1).
    const implemented = definition.kind === "effect" ? isEffectFunctionName(name) : HOST_PURE_FUNCTIONS.has(name);
    if (!implemented) refuse("function_not_implemented", `${path}/@call`);

    const args = call.args === undefined ? {} : isRecord(call.args) ? call.args : refuse("malformed", `${path}/args`);
    for (const key of Object.keys(args)) if (!definition.args.has(key)) refuse("unknown_property", `${path}/args/${token(key)}`);
    for (const [key, argument] of definition.args) {
      const at = `${path}/args/${token(key)}`;
      if (!Object.hasOwn(args, key)) {
        if (argument.required) refuse("missing_property", at);
        continue;
      }
      const value = args[key];
      switch (argument.type) {
        case "literalString":
          if (typeof value !== "string") refuse("literal_required", at);
          break;
        case "dynamicString":
          this.dynamic(value, at, depth + 1);
          break;
        case "value":
          this.value(value, at);
          break;
        case "valueMap":
          this.valueMap(value, at);
          break;
      }
    }
  }
}

/**
 * Compiles one A2UI 1.0 message against the pinned catalog and returns the first refusal.
 * The Gateway is the authority; this is the host's defence in depth, refusing the same
 * compositions with the same code and reason.
 */
export function compileComposition(message: unknown, catalog: CoreCatalog): CompileResult {
  try {
    new CompositionCompiler(catalog).message(message);
    return { ok: true };
  } catch (error) {
    if (error instanceof RefusalError) return { ok: false, error: { code: "VALIDATION_FAILED", reason: error.reason, path: error.path } };
    throw error;
  }
}
