# Core catalog v1

Dewee's core catalog is the signed, versioned set of components and functions that lane-3 compositions may use (issue #176; design in `plans/reports/261202-1130-design-lane3-composition-security-controls.md`, B1, B6, B7, U2 and S6). This folder is the shared contract: the host builds and the Gateway compile from the same pinned definition, so both refuse the same compositions with the same code.

**Status: proposal, first slice.** Fixed on dewee#3419 are the A2UI 1.0 messages and the effect functions `toolCall`, `dataSet`, `navOpen` and `mediaPlay`, each `requiresUserActivation`. Every other name here (the manifest fields, property and argument types, the catalog id, the envelope, the algorithm, the denial codes and refusal reasons) is a **proposal**. Where the definition lives is settled with dewee#3419, because the PRD makes the Gateway the owner of the catalog and composition schemas. Nothing renders from this contract yet.

| File | Purpose |
| --- | --- |
| `manifest.schema.json` | JSON Schema of the catalog manifest v1 (structure only; the compiled rules below also apply) |
| `signed-envelope.schema.json` | JSON Schema of the signed envelope |
| `signing-keys.json` | The pinned catalog public keys (staging and production). Both are `null` today |
| `vectors.json` | Manifest and composition vectors, with the expected denial or refusal |
| `signature-vectors.json` | Signature and catalog-acceptance vectors (generated, test keys only) |
| `test-catalog.manifest.json` | The TEST ONLY catalog manifest |
| `test-catalog.signed.json` | The same manifest, signed with a throwaway test key (generated) |

`packages/core/src/core-catalog.ts` and `core-catalog-signature.ts` hold the TypeScript side. `packages/core/scripts/sign-core-catalog-test-vectors.ts` regenerates the two generated files.

## Manifest

A manifest names its format (`manifestVersion: 1`), a `catalogId`, an integer content `version`, the A2UI `protocolVersion` (`"1.0"`, baseline `a2ui-project/a2ui@9319ced`; the A2UI basic catalog is never loaded) and, for a test catalog only, `test: true`. Unknown fields are refused everywhere.

- **Components** declare `actionable` and their properties. Each property has a type:
  - `literalString`: a literal string;
  - `dynamicString`: a literal, a direct `{"@path"}` binding or a call to a pure catalog function;
  - `variant`: one literal of `values` (semantic variants, never free styling);
  - `options`: a literal list of `{label, value}` strings. Picker options and table columns are literal-only: a binding or a call anywhere in the list is refused;
  - `children`: a list of component ids, or an A2UI template `{componentId, path}`;
  - `binding`: a direct `{"@path"}` binding;
  - `action`: an A2UI action. Only an actionable component may declare one.
- **Functions** declare `kind` (`effect` or `pure`), A2UI's `returnType`, `allowedCallers` and `requiresUserActivation`, and their arguments. Argument types are `literalString`, `dynamicString`, `value` (a literal or a direct binding, never an expression) and `valueMap` (an object of `value`s).

The caller rule is the design's `rendererOnly` (note B6). Carrying it in a manifest field named `allowedCallers` is a **proposal** (the coordinator's term on #176). It matches the A2UI 1.0 function definition, which has an `allowedCallers` field with the values `rendererOnly`, `agentOnly` and `rendererOrAgent` (`specification/v1_0/json/catalog_definition.json` at `9319ced`). Agent and renderer function calls are off in both directions in v1, so every function is `rendererOnly`.

## Compiled rules

These are compiled into each host build and the Gateway. Catalog JSON read at runtime never changes them, and a manifest that disagrees is refused at load with `rule_mismatch`:

- `toolCall`, `dataSet`, `navOpen` and `mediaPlay` are effects: `rendererOnly`, `requiresUserActivation: true`, callable only from `action.functionCall` on an actionable component, with no expression argument.
- No other effect exists in this build. Every other function is pure, `rendererOnly` and needs no gesture.
- Only an actionable component may declare an `action` property.
- The build implements the pure functions `formatString`, `regex` and `equals`. A call to a declared function the build does not implement is refused at compile, never routed to the agent.
- Until dewee#3234 (the attachment pipeline) is deployed, the media widget and `mediaPlay` are refused with `media_unavailable`.

## Composition refusals

`compileComposition` checks one A2UI 1.0 message against the pinned catalog. A refusal is `{code: "VALIDATION_FAILED", reason, path}`, with `path` a JSON Pointer into the message and no free text. This slice refuses:

| Reason | When |
| --- | --- |
| `send_data_model` | `createSurface.sendDataModel` is present, even `false` |
| `function_call_message` | `callRendererFunction`, `callAgentFunction` or `agentFunctionResponse` |
| `unknown_component` | a component the catalog does not define, including `Surface` |
| `unknown_function` | an `@call` outside the catalog's function table, including A2UI system functions |
| `function_not_implemented` | an `@call` the catalog declares but this build does not implement |
| `media_unavailable` | the media widget or `mediaPlay`, before dewee#3234 |
| `effect_outside_action` | an effect function anywhere except `action.functionCall` |
| `options_not_literal` | a binding or call in an option list |
| `literal_required` | a binding or call where a literal is required (a `formatString` template, a `regex` pattern) |
| `expression_in_effect_argument` | a call, a nested binding or a whole-object binding in an effect argument or action context |
| `user_message` | `userMessage` on `action.event` |
| `catalog_mismatch` | a surface, node or call `catalogId` other than the pin |
| `unknown_property`, `missing_property`, `malformed`, `limit_exceeded` | structural errors; expression nesting is capped at 4 (proposal) |

Later slices of #176 add the remaining refusals: an actionable control in a nested list template, `hidden` on an actionable control, a non-containing accessibility label, an assertive `live` region, bidi and zero-width characters in labels, the B4 landing table and the S2 size limits.

## Signed envelope

```json
{ "format": "dewee-signed/v1", "purpose": "catalog", "alg": "Ed25519", "keyId": "…", "payload": "<base64url>", "signature": "<base64url>" }
```

- `payload` holds the exact signed bytes (UTF-8 JSON for a catalog), base64url without padding. A pin's digest is `sha256:<hex>` of these bytes, so no JSON canonicalisation is needed.
- The signature is Ed25519 (proposal) over the [DSSE v1](https://github.com/secure-systems-lab/dsse/blob/master/protocol.md) pre-authentication encoding `"DSSEv1" SP len(type) SP type SP len(body) SP body`, with `type` = `application/vnd.dewee.<purpose>+json`.
- The verifier builds that encoding from the purpose it **expects**, never from the envelope's label. A denylist signature relabelled as a catalog therefore fails, even though the catalog key signs both.
- **Keys and purposes (U2).** Catalog and denylist signatures verify only against the catalog key; composition signatures only against a composition key. A deployment key or the composition-publishing key never verifies a catalog.
- **Denials** are typed and fail closed: `envelope_malformed`, `purpose_missing`, `purpose_mismatch`, `algorithm_unsupported`, `crypto_unavailable`, `key_unpinned`, `key_invalid`, `key_unknown` and `signature_invalid`. Catalog acceptance adds the manifest denials and `test_catalog_refused`.
- Verification uses the Web Crypto API, so it runs on web/PWA and in the desktop WebViews. Ed25519 support in every target WebView, WebKitGTK in particular, is **unverified**; an engine without it refuses with `algorithm_unsupported`.

## Keys

`signing-keys.json` pins public halves only, never a private key. A beta build trusts the staging slot; every other channel trusts the production slot.

- **Staging:** not pinned yet. Pinning it is a reviewed change to this file. Until then, catalog verification in a beta build fails closed with `key_unpinned`.
- **Production: a pre-stable blocker.** Choosing the production catalog-signing key, its custody and publishing a signed catalog need the owner's explicit approval. Until then, the slot stays `null` and every stable-build verification fails closed with `key_unpinned`.

## Test catalog (TEST ONLY)

`test-catalog.manifest.json` is marked `test: true`, and its id and title say TEST ONLY. It is signed with a throwaway key whose private half was generated in memory and discarded, and never used for staging. `acceptCatalog` refuses a test catalog unless the caller enables it.

- **Build flag:** `VITE_DEWEE_TEST_CATALOG=1` (proposal) enables it, through the only loader, `packages/app-core/src/features/core-catalog/test-catalog-loader.ts`. A release build sets `VITE_APP_VERSION`, which turns it off even when the flag is set.
- **CI:** `test-catalog-guard.test.ts` fails if `.github/workflows/release.yml` (the beta and stable builds) sets the flag, if a release build step does not set `VITE_APP_VERSION`, or if any application module other than the loader imports the fixture.

## Not in this slice

The pin allowlist and minimum version, the signed denylist (sequence, expiry, rollback refusal), composition signatures (issuer, workspace and review scope), the remaining compiler refusals above, the full component property sets and per-component permission data, rendering, the agent-facing A2UI catalog, and the compile-pass evaluations in CI.
