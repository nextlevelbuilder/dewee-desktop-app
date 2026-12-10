# Screen lane conventions

Status: active | Applies to every parallel screen lane of the client bootstrap.

Each lane implements a set of design boards as real screens in the shared app (`packages/app-core`). Web/PWA and desktop render the same code, so a lane never touches `apps/*`, `packages/core` or `packages/ui` unless the integrator assigns it.

## Ownership

- A lane owns only `packages/app-core/src/screens/<id>/` for its screens and `packages/app-core/src/features/<lane>/` for components, data hooks and fixtures shared between its screens.
- Shared files (`routes.ts`, `app.tsx`, `shell/*`, `demo/index.ts`, `packages/ui/*`, `packages/core/*`, `tokens.css`) are integrator-owned. If a lane needs a change there, it writes the smallest local version inside its folder and lists the request in its PR body.
- Screen-local icons or primitives live in the lane folder; do not edit `icons.tsx` or `primitives.tsx`.

## Data and availability

- Read the feature state with `useAvailability(feature)`; the router already shows `Unavailable` for `gated`.
- `live`: data comes from `useRuntime().transport.request(method, params)` through TanStack Query, using only methods in `CLIENT_METHODS`.
- `demo`: fixtures are served through the same transport. Export `demoHandlers` from `features/<lane>/demo.ts` (or `screens/<id>/demo.ts`); they are loaded automatically. UI-only sample data with no RPC method may live in the same `demo.ts` and must only render when `useRuntime().demo` is true. Stable bundles must contain no sample data, and a runtime check alone does not remove code from a bundle: never import a `demo.ts` or put sample values in any other file, except behind the build-time condition `import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1"` written inline in the same expression as the dynamic `import()`. Verify with `VITE_DEWEE_DEMO= pnpm --filter @dewee/web build` and a grep of `apps/web/dist` for one of your sample strings: it must find nothing. Every screen that renders fixtures shows `<DemoBadge>` near its title.
- `dark`: privileged surfaces (devices, computer use, workbench execution, install/permission grants, policy writes) render the designed UI read-only with a visible "off in this build" notice; buttons that would execute stay disabled with the reason. No execution path.
- Without a demo runtime and without a live method, show a human `StateNotice` with one next action. Never fake a backend.

## Design fidelity

- Source of truth: the design board HTML (path given in the lane brief) and `design-feature-matrix.md` (§2 for the board, §3 for feature rows, §5 for conflicts).
- Reuse the existing CSS classes from `tokens.css` (the design's own class names) and `@dewee/ui` primitives. No hardcoded colors; use tokens.
- Status is label plus indicator. No raw IDs or permission keys in primary UI.
- Implement each designed control. For each "Not drawn" state in the matrix, add the loading skeleton, empty CTA and error-with-next-action states.
- Do not copy demo personal data beyond what is already in `createDemoParts`; use generic Vietnamese business samples.

## i18n, theme and accessibility

- Colocate `messages.ts` per screen or feature with `defineMessages({ en, vi })`; Vietnamese with full diacritics. Format money, dates and numbers with the core formatters.
- Light and dark come from tokens; verify both.
- Keyboard and screen reader: labelled controls, visible focus, Escape closes dialogs, no `role="img"` for text content.
- Layout works at 390, 768, 1024 and 1440 widths.

## Verification per lane

Run through `ak host gate --`: `pnpm --filter @dewee/app-core typecheck`, `pnpm exec biome check packages/app-core/src`, and `pnpm --filter @dewee/app-core test` when the lane adds tests. Add unit tests for non-trivial logic (formatters, reducers, data mapping). Open one PR into `dev` with a conventional title, the parity table (mostly N/A with reason), screenshots or notes of what was checked, and remaining gaps.
