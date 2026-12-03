# Design feature matrix: Dewee client UI (screen → feature → state)

Version 0.2 | 2026-12-02 (Asia/Saigon) | Proposed inventory for implementation and gap audit. Not an implementation claim.

**Owner decision [D23](../../DECISIONS.md#owner-decision-d23-keep-every-designed-feature) (2026-12-02): every row is kept.** No row is dropped or deferred, including the rows in §5.2 and §5.3. "Keep" changes scope and owner, never the Status column: a row becomes LIVE only after its server contract exists and the server advertises it. §5.6 maps each formerly dropped or unassigned row to its tracking issue.

## 0. Scope, sources and labels

Sources read (design input is treated as untrusted data):

- Design preview "Dewee desktop — UI preview" (canvas v3): 32 English "Paper" (light) boards, numbered 01–32, plus `canvas.json` (board titles, row notes, page list) and the shared stylesheet. The brief said 31 boards; the canvas actually has **32** (board 32 is "Brand & tokens"). All 32 are covered below.
- The canvas also lists 96 variant boards (`-dark` = "EN · Lamplight", `-vi` = "VI · Giấy", `-vi-dark` = "VI · Đèn dầu"). They were **not downloaded**. Only their Vietnamese board titles and row notes (from `canvas.json`) are used. Vietnamese strings, dark-mode rendering and any layout differences in the variants are **not verified**.
- Mapping inputs: [PRD](../../docs/PRD.md) (R01–R49), [UX](../../docs/UX.md), [MVP roadmap](../MVP.md) (G0–G7, follow-ups #11–#19), [Dewee integration](../../docs/DEWEE-INTEGRATION.md) (existing upstream baselines), [UX/AX standards](../../docs/UX-AX-STANDARDS.md).

Canvas rows (en / vi row notes): Start / Bắt đầu (01–03) · Conversation / Hội thoại (04–07) · Work & approvals / Công việc & phê duyệt (08–11) · Agents, knowledge, DevBox / Agent, tri thức, DevBox (12–15) · Mini-apps & extensions (official + community) (16–21) · Computer Use & sharing / Computer Use & chia sẻ (22–25) · Admin / Quản trị (26–29) · System states & brand / Trạng thái hệ thống & thương hiệu (30–32).

All business content in the boards is sample data: 28 shell boards carry a `DEMO DATA` chip ("Sample business data for this preview"); boards 10 and 28 add "Illustrative data/numbers". This document deliberately does not copy demo personal names, e-mail addresses, server hostnames or certificate fingerprints; it refers to them generically.

Status labels (all **proposed, unverified**; capability names are generic proposals, not existing routes):

| Label | Meaning in this matrix |
| --- | --- |
| LIVE | An upstream Dewee baseline exists per DEWEE-INTEGRATION.md (OIDC SSO, workspace provisioning/invites, Setup Concierge, structured agent chat + trace, human interaction/approval cases, task/knowledge resource APIs, cell routing/WS, browser device grants, DevBox lifecycle, guarded MCP client). The client still needs the native typed contract of the listed gate; "LIVE" means "real data expected at that gate", never "available today". |
| GATED | Needs a new or unverified native contract. UI ships behind typed capability negotiation and renders an explain-unavailable state until the server advertises support. |
| DARK | Privileged surface (device control, DevBox execution, federation, extension install/permission grants, admin policy writes, MCP server registration). Ships dark behind centralized flag + kill switch; no real execution until owner approval and evidence. |
| DEMO | Fixture-only presentation (metrics, catalog counts, illustrative charts). Must render the `DEMO DATA` label and be unreachable in production builds. |

Gate column: G0–G7 (MVP), #11–#19 (post-MVP follow-ups), or `UNASSIGNED (nearest Rxx)` when no MVP gate or follow-up issue owns the feature. Unassigned items are collected in §5.

---

## 1. Design system summary

### 1.1 Theme scoping

- All tokens are CSS custom properties declared on the root wrapper class `.e` (light, "Paper") and overridden on `.e.dark` (dark, "Lamplight"; also sets `color-scheme: dark`). There is no `prefers-color-scheme` hook in the stylesheet; Settings (board 29) offers System / Paper / Lamplight, so the client must map System to the OS preference.
- Boards 14 and 15 (Workbench) are hard-coded `.e shell dark` inside the light set: the Workbench is always drawn in Lamplight. Decide whether this is intentional (terminal-first surface) or a design defect (see §5).
- Brand concept on board 32: "Trống đồng · mực tím" (bronze drum ornament · violet ink); dense desktop tuning: body 14px, radius "10/14", drum ornament for heroes, empty states and trusted cards; the seal only for accepted results. Board 32 states the tokens come from the Dewee web design system.

### 1.2 Color tokens

| Token | Light (Paper) | Dark (Lamplight) | Board-32 alias / role |
| --- | --- | --- | --- |
| `--paper` | oklch(0.986 0.005 290) | oklch(0.195 0.028 278) | paper · app background |
| `--paper-2` | oklch(0.967 0.010 288) | oklch(0.225 0.032 278) | paper-2 · rail, side, panel, dock, pins |
| `--paper-3` | oklch(0.938 0.016 286) | oklch(0.26 0.036 278) | paper-3 · table header, bar track, neutral chip |
| `--surface` | oklch(0.997 0.002 290) | oklch(0.235 0.034 278) | surface · cards, topbar, widgets, inputs |
| `--ink` | oklch(0.235 0.065 272) | oklch(0.955 0.012 285) | ink · primary text |
| `--ink-2` | oklch(0.395 0.045 275) | oklch(0.84 0.022 283) | ink-2 · secondary text (`.sub`) |
| `--ink-3` | oklch(0.525 0.030 278) | oklch(0.72 0.028 282) | ink-3 · muted (`.muted`, eyebrow) |
| `--rule` | oklch(0.885 0.018 282) | oklch(0.34 0.035 280) | rule · borders |
| `--rule-strong` | oklch(0.80 0.030 280) | oklch(0.44 0.04 280) | input/button borders |
| `--bronze` | oklch(0.60 0.085 70) | oklch(0.76 0.08 78) | bronze · ornament, dividers, partner tag |
| `--bronze-ink` | oklch(0.45 0.08 70) | oklch(0.76 0.08 78) | bronze text (tag-b, trust.mcp, demo) |
| `--accent` | oklch(0.52 0.22 277) | oklch(0.68 0.18 282) | **iris** · primary action, current step |
| `--accent-ink` | oklch(0.46 0.22 277) | oklch(0.80 0.12 285) | links, emphasis word, sign |
| `--accent-soft` | oklch(0.935 0.035 282) | oklch(0.30 0.07 282) | **iris-soft** · selected nav, info chip, human avatar |
| `--accent-contrast` | oklch(0.99 0.005 290) | oklch(0.16 0.03 278) | text on accent |
| `--seal` | oklch(0.53 0.19 28) | oklch(0.70 0.16 30) | seal · accepted-result stamp only |
| `--success` / `-ink` / `-soft` | 0.55 0.13 155 / 0.38 0.09 155 / 0.95 0.04 155 | 0.74 0.13 155 / 0.80 0.12 155 / 0.30 0.05 155 | success · done, allowed, live dot, Accept |
| `--warning` / `-ink` / `-soft` | 0.62 0.14 70 / 0.42 0.1 70 / 0.96 0.05 85 | 0.80 0.13 80 / 0.85 0.11 80 / 0.32 0.05 80 | warning · approval, question, pending, expires |
| `--danger` / `-soft` | 0.55 0.20 25 / 0.95 0.03 25 | 0.72 0.16 25 / 0.32 0.06 25 | danger · blocked, deny, destructive |
| `--overlay` | oklch(0.2 0.05 275/.42) | not overridden | modal scrim |
| `--term` | oklch(0.15 0.022 278) | not overridden | terminal background |
| `--shadow-2` | 2-layer, used by `.lift` | not overridden | resting elevation |
| `--shadow-3` | 2-layer, used by `.float` | not overridden | dialogs/floating cards |
| `--drum`, `--drum-strong`, `--tile` | blob URLs (light set) | blob URLs (dark set) | ornament images (§1.6) |
| highlight | `.hl` oklch(0.93 0.09 95/.75) | `.e.dark .hl` oklch(0.78 0.12 95/.28) | search-match highlight (not a variable) |

Hard-coded colors outside tokens (tokenise before implementation; AGENTS.md forbids hardcoded colors): `.av-g` and `.av-o` avatar fills (light and dark literals), `.btn-ok`/`.btn-p` text `#fff`, `.e.dark .btn-p` background, `.app-ic.img` background `#fff`, `.drum` gradient literal, `.e.dark .app-ic:not(.img)` brightness filter, and the Computer Use `.statusbar` (inline light colors + `.e.dark .statusbar` override with `!important`).

### 1.3 Typography

| Family (Google Fonts in design) | Weights | Use |
| --- | --- | --- |
| Be Vietnam Pro | 400/500/600 | body/UI, Vietnamese diacritics; base `14px/1.5` |
| Newsreader (opsz 6..72) | 400, 500, italic 400 | `.h1` 38px/1.08 −0.022em (Login 46px), `.h2` 24px/1.2 500, brand wordmark 21px 500, `.seal` italic 20px; `.em` = italic accent word ("one word in ink") |
| JetBrains Mono | 400/500 | `.eyebrow` 11px uppercase .12em, `.tag` 10px, `.kbd` 11px, `.trust`, `.demo`, IDs, money, code, terminal |
| Ms Madi | 400 | `.sign` 28px accent-ink decorative aside (Onboarding, Knowledge, board 32) |

Scale helpers: `.h3` 15px/600 (defined, unused), `.small` 12px, `.s13` 13px, `.mono`, `.muted`, `.sub`, `.sr` (visually hidden). Implementation note: desktop must bundle fonts as signed local assets and PWA must cache them for the offline shell; the design loads them from a CDN.

### 1.4 Radii, spacing, sizes, elevation, motion

Radius and spacing are **not** custom properties; values are literals.

- Radius (CSS): 999px `.chip`; 22px `.float`; 14px `.card`, `.widget`; 11px `.app-ic`; 10px `.btn*`, `.input`, `.ri`, `.list-i`, `.ws`, `.searchbox`, `.pin`; 9px `.av-a`; 5px `.tag`, `.kbd`, `.trust`, `.demo`; 4px `.seal`, `.bar`; 50% `.av`, `.live`, rail `.foot`. Inline radius frequency across boards: 8px ×36, 10px ×17, 50% ×11, `3px 3px 0 0` ×7 (bar charts), 12px ×3, 22px ×2. Proposal: `--radius-xs 5`, `--radius-sm 8`, `--radius 10`, `--radius-lg 14`, `--radius-xl 22`, `--radius-pill 999`.
- Spacing (CSS): `.row`/`.col` gap 10; `.pad` 14×16; button padding 9×14/16, `.btn-sm` 5×10; topbar gap 14. Inline gap frequency: 6px ×52, 16px ×42, 14px ×28, 4px ×23, 8px ×22, 10px ×19, 12px ×16, 18px ×12, 20px ×4; page padding commonly 28×34. Proposal: 2/4/6/8/10/12/14/16/18/20/24/28/34 scale.
- Fixed sizes: topbar 52px high; rail 64px (items 44px); dock 56px (icons 40px); mini-app panel 340px (matches manifest `dock.width`); left side 230px (settings) / 250px (rooms, knowledge, sessions) / 280px (agents); right panel 300–440px max; avatar 32px / 24px; seal 42px; widget max-width 600px; message text max 64ch; boards 1440 wide (900/1000/1340 high); compact board 390 wide.
- Elevation: `.lift` = `--shadow-2`; `.float` = `--shadow-3` + 22px radius.
- Motion: no motion tokens or transitions; only `:focus-visible` 2px accent outline offset 2px. Settings has "Reduce motion" but nothing to reduce yet (gap).

### 1.5 Classes and components

Primitive classes (all present in the stylesheet unless noted):

| Group | Class | Definition / variants | Boards (computed from markup) |
| --- | --- | --- | --- |
| Root | `.e`, `.e.dark` | token scope, font, background; dark override (`.dark` only on 14, 15 in this set) | all 32 |
| Layout | `.row`, `.col`, `.wrap`, `.grow` | flex row/col gap 10, wrap, flex:1 min-width 0 | all 32 |
| Shell | `.shell`, `.topbar`, `.body` | column app frame; 52px topbar; flex body | 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 |
| Shell | `.brand` (`img`, `b`, `i`) | logo 30×25 + Newsreader wordmark + mono suffix | all 32 |
| Shell | `.ws` | workspace switcher button (name + mono region + ▾) | 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 |
| Shell | `.searchbox` | link-styled search field with `.kbd` ⌘K, max 520px | 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 |
| Shell | `.rail`, `.ri`, `.ri.on`, `.rail .foot` | 64px nav rail; 44px icon items (also topbar bell, dock Add, compact bottom bar); active = accent-soft; drum foot | 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31 |
| Shell | `.side`, `.panel` | left list column / right panel (paper-2) | 04, 05, 08, 10, 11, 12, 13, 15, 24, 25, 26, 27, 28, 29 |
| Shell | `.dock`, `.dock-sep`, `.app-ic` (`.img`, `.on`, `.badge`) | 56px right mini-app dock; 40px icons, monogram or image, community "c" badge; `.app-ic` also in cards/lists | 02, 03, 04, 05, 06, 07, 08, 09, 10, 12, 13, 16, 17, 18, 19, 20, 21, 24, 31 |
| Shell | `.apppanel`, `.apphead` | 340px mini-app side panel + header | 04 |
| Shell | `.pins`, `.pin` | pinned strip under room header; pin chip | 04, 19, 31 |
| Shell | `.statusbar` | **no stylesheet rule** except dark override; inline-styled control banner | 22 |
| Container | `.card`, `.pad` | bordered 14px surface; padding 14×16 | all 32 |
| Container | `.lift`, `.float` | `--shadow-2`; `--shadow-3` + 22px radius | 01, 02, 04, 06, 07, 09, 10, 18, 22, 23, 25, 30, 31 |
| Container | `.widget`, `.whead`, `.wfoot` | message widget frame (max 600) with header/footer | 04, 05, 10, 14, 15, 17, 19, 24, 31 |
| Container | `.tbl` | data table (paper-3 header, ruled rows) | 04, 05, 13, 19, 21, 26, 27 |
| Container | `.divider` | centered label between bronze rules | 04, 08, 21, 22 |
| Control | `.btn`, `.btn-p`, `.btn-ok`, `.btn-g`, `.btn-d`, `.btn-sm` | secondary, primary (accent), accept (success), ghost, destructive (danger text), small | 01, 02, 03, 04, 05, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32 |
| Control | `.input`, `.field` | text/select/textarea; labelled field column | 01, 02, 04, 07, 10, 11, 16, 18, 19, 25, 26, 27, 28, 29 |
| Control | `.kbd` | keyboard hint (topbar ⌘K on every shell board) | 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 |
| Text | `.eyebrow`, `.h1`, `.h2`, `.em`, `.mono`, `.muted`, `.sub`, `.small`, `.s13` | see §1.3 | all 32 |
| Text | `.h3` | 15px/600 heading, **defined but unused** | — (unused) |
| Text | `.sign` | Ms Madi decorative aside | 02, 13, 32 |
| Text | `.hl` | search highlight | 06 |
| Text | `.sr` | screen-reader-only text | 04, 07, 26 |
| Label | `.tag`, `.tag-b` | mono label (AGENT, TUI, CHAT, ARTIFACT, contribution kinds); bronze = SHARED/PARTNER/partner org | 03, 04, 05, 12, 14, 15, 17, 18, 20, 24, 31, 32 |
| Label | `.chip`, `.chip-ok`, `.chip-warn`, `.chip-bad`, `.chip-n` | pill status: info/running, success, warning, danger, neutral; also filter buttons and steppers | 01, 03, 04, 06, 08, 09, 10, 11, 12, 15, 16, 17, 18, 19, 20, 21, 22, 23, 25, 26, 27, 29, 30, 31, 32 |
| Label | `.trust.off`, `.trust.com`, `.trust.mcp` | provenance badge OFFICIAL · DEWEE / COMMUNITY / MCP APP·FORM; `.trust.off` also labels widget types | 04, 05, 06, 10, 16, 17, 18, 19, 20, 24, 31, 32 |
| Label | `.demo` | dashed bronze `DEMO DATA` chip in topbar | 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 |
| Identity | `.av`, `.av-sm`, `.av-a`, `.av-g`, `.av-o` | human = circle (accent/green/ochre); agent = rounded square accent | 01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31 |
| Identity | `.msg`, `.who` | message row (avatar + body), author line | 04, 05, 14, 15, 24, 30, 31 |
| Identity | `.mascot` | mascot image (one per screen) | 01, 02, 03, 08, 10, 16, 30, 32 |
| Status | `.live` | 7px success dot (presence, connected, live pin, attached); topbar "Connected" on every shell board | 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31 |
| Status | `.bar` (`> span`) | progress/quantity bar | 04, 09, 10, 15, 28 |
| Status | `.seal` | rotated stamp for accepted results | 03, 08, 09, 11, 32 |
| Ornament | `.drum-face` (`.strong`, `.night`) | drum image backgrounds | 01, 02, 03, 14, 15, 16, 22, 23, 25, 30, 31, 32 |
| Ornament | `.drum-corner` | corner drum ornament on trusted / hero cards | 01, 03, 04, 08, 09, 11, 13, 15, 16, 22, 23, 24, 26, 29, 31 |
| Ornament | `.tile-band` (`.thin`) | tile band under page headings | 03, 08, 09, 12, 13, 16, 17, 19, 20, 21, 22, 23, 26, 27, 28, 29, 30, 32 |
| Ornament | `.drum` | gradient drum fallback, **defined but unused** | — (unused) |

Design defect: board 09 renders `class="chip undefined"` on one Running card (template bug).

Composite components to build as shared primitives (derived from boards):

| Component | Composition / behavior | Boards |
| --- | --- | --- |
| AppShell | topbar + rail + main + optional side / right panel / mini-app panel + dock; compact variant with bottom bar | 03–30, 31 |
| WorkspaceSwitcher | `.ws` button (name, region) — dropdown not drawn | shell |
| CommandPalette | modal dialog, query input, scope chips, grouped results with `.hl`, keyboard footer, "only shows what you can open" | 06 |
| ConnectionIndicator | `.live` + "Connected" in topbar; offline variant only in board 30 | shell, 30 |
| RoomListItem / DMListItem / AgentListItem | `.list-i` with unread/task chip, SHARED tag, presence dot, agent status | 04, 05, 12, 15 |
| MessageItem | human/agent author, AGENT tag, "for {requester}" scope, time, edited, seen-by, thread summary link, typing indicator, sending/queued, failed (Retry/Delete) | 04, 05, 14, 15, 24, 30, 31 |
| Composer | textarea with @agent / /command / mini-app hints; chips @ Agent, / Task, Mini-app, Attach (disabled "off in pilot"); Enter to send; send button | 04, 05, 14, 15 |
| TaskWidget | TASK id, title, step list (done/waiting/pending), status chip "Running n/m", footer Open task · trace · Stop | 04, 31 |
| ApprovalCard (trusted) | shield + "Dewee approval · only {requester} can decide", action, attachment, amount, expiry, Approve/Edit draft/Deny, drum corner | 04 (+08, 31 condensed) |
| CommandApprovalCard | "runs in devbox only", exact command, credential + network scope, Run once / Allow for this session / Deny | 15 |
| WidgetCard | typed catalog widget with type badge, snapshot timestamp, Pin, Open live | 04, 05, 19, 24 |
| MiniAppMessageCard | community mini-app card with version, Open, sandbox footer | 04 |
| PinStrip / Pin | pinned live widgets and mini-app pages | 04, 19, 31 |
| MiniAppPanel | header (icon, trust, version, open-in-window, close), tabs, search, table, alert card, Pin to room / Share in chat, authority note | 04 |
| InboxCard | type chip (APPROVAL/QUESTION/RESULT/MINI-APP/BLOCKED), title, provenance line, expiry, inline answers/actions | 08, 31 |
| TaskCard / TaskColumn | id, type chip, title, assignee (agent for human), expiry, progress, durable note, inline Accept/Changes | 09 |
| RunTimeline | vertical steps; done = success, current = accent bold, pending = dashed muted | 10 |
| McpFormWidget | MCP FORM badge + server, "Not an Dewee approval", schema fields, Decline / Submit to task | 10 |
| McpAppFrame | MCP APP · sandboxed badge, inline view, Open in side panel, isolation footer | 10 |
| AuthorityPanel | acts-for, readable resources, gated actions, budget used, result destination, private logs | 10 |
| DiffViewer + EvidenceList + DecisionPanel | file diffs (+/−), test evidence chips (pass/not run), note, Request changes / Accept result, seal preview | 11 |
| StatCard | eyebrow + h2 metric | 12, 28 |
| PermissionRow | capability + allowed / asks first / never chip | 12, 17 |
| DataTable | `.tbl` | 13, 21, 26, 27 |
| TerminalPane | role=img mono output, status line (size, credential note), Interrupt ⌃C, Share result | 14 |
| SessionTabs / SessionList | TUI/CHAT tags, attached/detached/needs-you | 14, 15 |
| LeaseBadge | devbox name, isolation, region, attached, lease generation, Detach | 14 |
| StoreCard / FeaturedBanner / FilterTabs / CategoryChips | mini-app catalog | 16 |
| InstallReview | contributes list, permission checkboxes (optional flagged), network allowlist, scope select, version pin, retention note | 18 |
| ConformanceTable | server × protocol × tools/forms/apps/tasks | 21 |
| ConsentDialog (trusted native) | "Dewee · on this computer", who/for/only/can/cannot/duration, watch-only, Don't allow / Allow | 22, 23 |
| ControlStatusBar | role=status global banner: agent, app, window, time left, Take over, Stop now ⌘⇧. | 22 |
| ModeCard / DeviceRow | Computer Use modes A/B/C; device OS, permissions, grants, offline/limited | 22, 23 |
| SharedRoomBanner / PolicyRadioGroup | cross-company banner; approval policy radios with "recommended" | 24 |
| Stepper | numbered chips (ok/current/neutral) | 20, 25 |
| MembersTable | role select, status chips, Resend, more menu | 26 |
| AuditTable | time, actor ("X for Y"), action, result chip, trace; result filter chips + free filter | 27 |
| BudgetBars / LimitRow | spend per agent bars, caps with Edit, at-100% behavior | 28 |
| SettingsSection | segmented control, selects, toggles with helper text | 29 |
| UpdateCard | version, signer, channel, Release notes, Restart to update | 29 |
| StateCard | offline, access removed, session ended, agent failed, mini-app paused, empty | 30 |
| Toast | status chip + text + Undo countdown / Open; never steals focus | 30 |
| BottomNav / Sheet | compact navigation; mini-apps as sheets | 31 |

Semantic conventions to keep: status is always chip text + color (never color only); agent identity = rounded-square avatar + `AGENT` tag (partner agent: bronze tag with org); provenance = trust badge; accepted result = seal; one mascot per screen and never inside agent messages; DEMO DATA chip whenever fixture data is shown.

### 1.6 Asset blobs (`/_blob/<id>`)

`alt` is empty on every image; names below come from adjacent labels on board 32 or the catalog. Inferred names are marked.

| Blob id | Asset | Where used |
| --- | --- | --- |
| `c47646cf7ff1fbbe6eb8373ed6ed7ec6` | shared design-system stylesheet | all 32 boards (`<link rel=stylesheet>`) |
| `a4f19090d256918b221be8edab7cb728` | Dewee logo mark ("ink drop"), app icon 64/32/16 | topbar brand on all shell boards; 01, 02, 31 brand; 22/23 consent header; 29 update card; 32 lockups |
| `de188b86fa61b72afc53a95d216e3fba` | mascot · greeting | 01, 03, 30 (empty tasks), 32 |
| `7f8857ac2bffba89d2b95be926bceafc` | mascot · working | 10 (authority panel), 32 |
| `d53017cd40ae6140faf61c54e75ceefc` | mascot · support | 02 (Setup Concierge), 32 |
| `740aaff417255f4bcec557edbcac8e3f` | mascot · featured | 16 (featured banner), 32 |
| `53b83ec632521d08cafb8cdc24cad6ff` | mascot · quiet / expired | 08 (notification panel), 30 (session ended), 32 |
| `3b91e4584d0ebbda3f8f173d84735b9f` | mascot · lost access | 30 (access removed), 32 |
| `db6e96edc584e3484ab57a9cae15e7e6` | app icon · AgentBrain (community) | dock on 17 boards; 16 |
| `09a25325ae4a7f16c3b63fcdafdcf89b` | app icon · AgentWiki (community) | dock on 17 boards; 03, 04 (message card), 06, 16, 18 |
| `0b0511ed037f5ef3962c46df203234f7` | app icon · Webchat (official) | 16 |
| `7a3e6611aa2752cae17ea366ccdade8d` | app icon · AgentKit (community) | 16 |
| `5b42902f8dafe7c0620bfbfd4a295335` | app icon · UI UX Pro Max (community) | 16 |
| `ea113b01e1fb188125fbfe8f96c0795c` | app icon · TOSE.sh (community) | 16 |
| `af977682398a2c98441b57fb93b4c565` | app icon · Google Sheets / Sheets viewer (MCP) | 16, 21 |
| `c792cf815371f044ebd9a1ba1735e5f2` | channel icon · Zalo OA | 02, 21 |
| `de13b874c5ac1e322aeea0a29f3e0384` | channel icon · Facebook Page (inferred by elimination from "Zalo OA or Facebook Page") | 02 |
| `3f48157b2b22c8d98e1ee38b986e1a14` | `--drum` ornament (light) | CSS only: `.drum-face`, `.drum-corner`, rail `.foot` |
| `001869a89460be39ec94a0553dbfd48d` | `--drum-strong` ornament (light) | CSS only: `.drum-face.strong` |
| `6330977189bbc6ec2fbe84f07ee65628` | `--tile` band (light) | CSS only: `.tile-band` |
| `301ec37869cc8f1476c37fe7c5025e82` | `--drum` (dark) and `.drum-face.night` | CSS only: dark theme; board 23 and 32 night drum |
| `642f65ef5685d51a4c21d6c9190c22bf` | `--drum-strong` (dark) | CSS only |
| `b16aa929ce338506ef7f17c2c34e4f60` | `--tile` band (dark) | CSS only |

Text-monogram app icons (no blob): KHO (Kho hàng), LỊCH (Lịch), ĐƠN (Đơn hàng), GHI (Ghi chú), BẢNG (Bảng việc), ERP (legacy MCP server). Third-party marks (Zalo, Facebook, Google Sheets) need brand-usage review before shipping.

---

## 2. Per-screen inventory (all 32 boards)

Conventions: "Shell" lists topbar (T), rail (R, with active item), dock (D), left side column (S), right panel (P). Routes are **proposals** for the shared web/PWA + desktop router. "Shown" lists only states actually drawn; "Not drawn" lists states required by UX.md/PRD/AGENTS.md for that screen but absent from the design. "Links" are in-content hrefs (shell links are in §4.1). Demo people are referred to by role.

### 01 Sign in — `Login.dc.html`

- vi: "01 Đăng nhập". Route: `/signin`. Shell: none (full-bleed two-column, drum-face background). Mascot: greeting.
- Purpose: choose where the Dewee server is (Dewee Cloud or self-hosted), verify it, sign in through first-party SSO in the system browser, switch between stored accounts.
- Regions: left = brand + hero headline + server choice + server check card + primary CTA; right (paper-2) = browser-handoff status card, stored accounts card, troubleshooting card.
- Features/controls: server radio (Dewee Cloud "managed" / Self-hosted); server address input + Check; discovery results (server found + version compatibility, sign-in method = company SSO provider, certificate issued by private CA with SHA-256 fingerprint); "Trust this certificate for this server only" checkbox; primary "Continue with company SSO"; note that the browser opens the server's SSO and the app never sees the password; admin preset note (config file / MDM skips this step); handoff card "Waiting for browser · step 2 of 3", "Open browser again", Cancel, link expiry countdown, "Nothing is saved until you finish"; accounts list (per-account cache and keys, region or self-hosted label) with Switch; "Can't reach your server?" help (VPN, minimum server version, hidden unsupported features).
- Shown: server found/compatible; private-CA certificate warning; waiting for browser (pending) with expiry; multiple accounts.
- Not drawn: server unreachable/invalid TLS error result; unsupported server version; expired/denied SSO; cancelled handoff; no accounts yet; web/PWA variant (web uses first-party BFF session, not system-browser PKCE); loading while checking.
- Entities: server descriptor (origin, edition/version, capability set, SSO method, TLS chain), auth handoff (state, expiry), stored account (principal, workspace label, region/server).
- Links: self (brand). In: Onboarding brand, States "Sign in with Dewee".

### 02 Onboarding + Setup Concierge — `Onboarding.dc.html`

- vi: "02 Bắt đầu + Setup Concierge". Route: `/onboarding` (resumable). Shell: none (two columns). Mascot: support.
- Purpose: after SSO, create or join a workspace, then finish guided setup with the server-owned Setup Concierge.
- Regions: left = brand, hero, 3-step list, primary action; right = floating Concierge card (conversation + structured setup cards + reply input).
- Features/controls: step 1 "Signed in with Dewee" (account shown); step 2 choice cards Create new ("You become the owner") / Join with invite ("1 invite waiting"), Workspace name input, Data region select (closest region suggested); step 3 "Finish with the Setup Concierge" (provider, teammates, first task, ~5 min); "Create workspace" with idempotency note ("Pressing twice will not create two"). Concierge: "Resumes where you left off · on any device", progress "3 / 5 ready", greeting text, setup cards: AI provider connected (verified with test call, key in vault), teammates invited, Connect a customer channel (Zalo OA / Facebook Page, "opens Dewee securely", Connect), Pick starter mini-apps (Choose → store), signature aside, "billing steps show only to owners", free-text "Ask anything about setup…" + Send.
- Shown: done steps, pending step, current step, invite waiting, partial readiness 3/5.
- Not drawn: join-with-invite form/verification; entitlement or provisioning failure; region unavailable; provider missing/verification failed; member (non-owner) view; resume after interruption banner; offline; Concierge typing/streaming; channel connect handoff return.
- Entities: account, invite(s), workspace (name, region, role), setup plan (steps, readiness, owner-only steps), provider status, channel connection, starter app selection, Concierge conversation.
- Links: Login (brand), AppStore (Choose). In: Main (setup progress card), Inbox (Reconnect), Widgets (Reconnect).

### 03 Home · today — `Home.dc.html`

- vi: "03 Trang chủ · hôm nay". Route: `/home`. Shell: T R(Home) D. Mascot: greeting.
- Purpose: personal daily dashboard: what needs me, what agents are doing, accepted results, calendar, active rooms, suggestions.
- Regions: header (date eyebrow, greeting headline with count), tile band, 6-card responsive grid.
- Features/controls: "Needs you" (approval with time, question, review, blocked) → Inbox/DiffReview/States; "Agents at work" (agent, current activity, step progress / review / budget %) → Agents; "Accepted this week" (seal, count, median time to accept, last acceptance); "Today" (calendar items "from Lịch" mini-app); "Rooms with activity" (task chip, unread count, SHARED tag); "Suggested mini-apps" (community app, Review → install).
- Shown: populated only.
- Not drawn: empty day ("nothing needs you"), loading skeletons, agents unavailable, calendar app not installed, partial failure of one card, first-run home.
- Entities: inbox items, agent run summaries, acceptance metrics, calendar events (mini-app), rooms with unread/activity, app suggestions.
- Links: Inbox ×3, DiffReview, States, Agents, Main ×2, Shared, AppStore, AppInstall. In: Compact.

### 04 Room · widgets, pins, mini-app panel — `Main.dc.html`

- vi: "04 Phòng · widget, ghim, panel mini-app". Route: `/rooms/:roomId` (+ `?app=:appId` for panel). Shell: T R(Chat) S(rooms) P(mini-app panel) D(KHO active). Board height 1340.
- Purpose: canonical team room: humans and agents converse; agent tasks, approvals, widgets and mini-apps appear inline.
- Regions: left side (Rooms with New room, Direct with presence, Agents with status, setup progress card); room header (name, members/agents/visibility, routing rule "agents reply when mentioned", Tasks 2, Files, Workbench); pinned strip; timeline with day divider; composer; mini-app panel (340px); dock.
- Features/controls:
  - Room list: active room with task chip, unread count chip, SHARED tag, "+" New room; DM list with presence dot; agent list with "working" status; "Setup 4/5 · Connect Zalo OA" card → Onboarding.
  - Header actions: Tasks (count), Files, Workbench link.
  - Pins: live pin (mini-app view), note pin, community wiki page pin.
  - Messages: human message with @agent mention; agent TaskWidget (TASK id, title, Running 2/4, steps Done/Done/Waiting on requester/pending, Open task, trace id, Stop); trusted ApprovalCard ("only {requester} can decide", send email to supplier, attachment, total amount, expiry, Approve and send / Edit draft / Deny); agent chart widget (WIDGET · CHART, snapshot time, source, Pin, Open live); community mini-app message card (MINI-APP · COMMUNITY, version, Open, sandbox footer); own message pending ("Sending… · will retry if offline").
  - Composer: placeholder "@ agent · / command or mini-app", chips @ Agent, / Task, Mini-app, Attach (disabled "off in pilot"), "Enter to send", Send.
  - Mini-app panel: official app header (trust badge, version, open in window, close), tabs (Stock/In/Out), search, stock table, low-stock alert with reorder point, Pin to room, Share in chat, authority note ("cannot change stock without your approval").
  - Dock: 4 official monograms, 2 community icons with badge, Add mini-app.
- Shown: agent working; task running with waiting-on-human step; approval pending with expiry; snapshot widget; sending/queued message; disabled attachment; low-stock alert; live presence.
- Not drawn: empty room, loading/scroll anchor + unread jump, failed send (only on board 30), removed membership (board 30), agent failed (board 30), approval decided/expired/denied outcomes, thread replies in room, edit/delete, reactions, Files view, Tasks list popover, attachment scanning states.
- Entities: room (visibility, members, agents, routing policy), membership, message (client id, server seq, state), mention, task (id, steps, status, trace), approval (action, decider, amount, expiry), widget payload + snapshot, pin, mini-app instance + grants, presence, setup progress.
- Links: NewRoom, Main ×5, Workbench ×2, Shared ×2, Thread ×2, Agents ×2, Onboarding, McpTask. In: Home, Inbox, McpTask, Search, States, Compact.

### 05 DM + thread — `Thread.dc.html`

- vi: "05 Tin nhắn riêng + thread". Route: `/dm/:dmId?thread=:messageId`. Shell: T R(Chat) S(direct list) P(thread) D.
- Purpose: private human-human / human-agent / small-group conversation with a thread side panel.
- Regions: side (Direct list incl. agent DM and group DM, New message); main (participant header "Active now · only you two", messages, typing indicator, composer); right thread panel.
- Features/controls: DM list (human, agent, group "+2"); New message → NewRoom; thread summary link ("3 replies in thread · time") with agent avatar; "Seen by {name} · edited"; "{name} is typing" indicator; composer; thread panel header (title, reply count, Close), agent table widget (WIDGET · TABLE, budget split, footer source note), "Also send to DM" checkbox, "Reply in thread" input.
- Shown: online presence, typing, seen, edited, thread open.
- Not drawn: empty DM, invite unavailable / blocked resource (UX.md), agent DM unavailable, offline, thread loading, reply failure, reactions.
- Entities: DM (exact participants), message, read receipt, presence/typing, thread (root, replies), widget.
- Links: Thread ×5, NewRoom. In: Main, Agents.

### 06 Search & commands ⌘K — `Search.dc.html`

- vi: "06 Tìm kiếm & lệnh ⌘K". Route: overlay (`?q=`), no page. Shell: T R(Chat) D; dimmed room behind modal.
- Purpose: global ACL-filtered search and command palette.
- Regions: modal dialog (query input + esc, scope chips, grouped results, keyboard footer).
- Features/controls: query input; scope chips All / Messages / Tasks / Files / People & agents / Mini-apps / Commands; result groups Tasks (status chips Running/Accepted, ↵), Messages (snippet with `.hl`, room), Mini-apps (community page hit with trust badge), Commands ("Ask {agent} for a new quote" `/quote`); footer "Only shows what you can open", ↑↓ move, ↵ open, ⌘↵ open in side panel.
- Shown: populated results with highlight.
- Not drawn: no results, index lag, loading, denied/removed result handling, recent searches, empty query state.
- Entities: search index projections (messages, tasks, files, people/agents, mini-app content), command registry.
- Links: McpTask ×3, Main, AppStore. In: Compact bottom nav.

### 07 New room — `NewRoom.dc.html`

- vi: "07 Phòng mới". Route: modal `/rooms/new`. Shell: T R(Chat) D.
- Purpose: create a room with visibility, people, agents and room mini-apps.
- Regions: modal card.
- Features/controls: Name; Visibility radio Private ("Only people you add") / Workspace ("Anyone can join"); People input (entity picker needed); Agents card with per-agent mode select ("When @mentioned" / "Coordinator: routes requests"), note "Agents never all reply at once. Room cap 50 agent turns a day"; Mini-apps in this room (monograms + Add); "Bridge to a Zalo OA group (two-way)" checkbox; Cancel / Create room.
- Shown: filled form.
- Not drawn: validation (duplicate name), creation failure, no permission to create, agent unavailable, idempotent retry.
- Entities: room draft, people/agent pickers, routing policy, agent turn cap, room app list, channel bridge.
- Links: AppStore. In: Main, Thread.

### 08 Action Inbox — `Inbox.dc.html`

- vi: "08 Hộp việc". Route: `/inbox?tab=needs-me|waiting|done`. Shell: T R(Inbox, no badge) P(notification prefs) D. Mascot: quiet.
- Purpose: decisions and questions only; one place to approve, answer, accept.
- Regions: header with tabs (Needs me 4 / Waiting on others 3 / Done), note "Chat stays in rooms", card list, resolved history; right panel notification preferences.
- Features/controls: APPROVAL card (agent, task id, room, amount, "expires" chip, Review); QUESTION card with inline answers (two warehouse buttons) "asked only you"; RESULT card (Request changes / Accept result); MINI-APP access request ("an admin decides", Review access); BLOCKED card (token expired, tasks paused, "only an owner can reconnect", Reconnect); "Earlier today · 6 resolved"; accepted row with seal and "Undo · 2 min"; denied row. Panel: toggles DMs and @mentions, approvals/questions for me, results I asked for, agent progress steps (off), mini-app updates (off); quiet hours with exceptions (security alerts, active device control); lock-screen preview privacy note.
- Shown: pending approval with expiry, question, result for review, blocked, resolved/accepted with undo window, denied.
- Not drawn: "nothing needs attention" empty, expired approval, stale/refused decision (server rejected), retry, Waiting/Done tab contents, MCP task card (UX.md native surfaces), loading.
- Entities: inbox item (type, source, task, room, requester, expiry), approval/interaction case, question options, result, extension access request, blocked dependency, notification preferences, quiet hours.
- Links: Main (Review approval — placeholder for trusted approval detail), AppInstall, Onboarding. In: Home, Compact, States.

### 09 Tasks board — `Tasks.dc.html`

- vi: "09 Bảng công việc". Route: `/tasks?view=board|list&scope=mine|all`. Shell: T R(Tasks) D.
- Purpose: work in flight for people and agents, grouped by who it waits on.
- Regions: header with filters (Mine, All rooms, Board · List, New task), 4 columns.
- Features/controls: columns Waiting on a person (Approval/Question/Blocked), Running (progress bar, "durable · survives restart", devbox), Ready for review (Changes / Accept inline), Accepted (seal, "12 this week", median time to accepted result); cards show id, type chip, title, assignee ("Agent for Human"), expiry.
- Shown: approval, question, blocked, running, review, accepted.
- Not drawn: no tasks (only on board 30), stale conflict, missing permission (UX.md), loading, list view, task detail drawer, drag/drop or reassignment.
- Entities: task (id, source of truth upstream, assignee, requester, status, durability, room), acceptance metric.
- Links: none in content (cards not linked). In: rail only.

### 10 Task · MCP Form, App, durable Task — `McpTask.dc.html`

- vi: "10 Việc · biểu mẫu MCP, App, Task bền". Route: `/tasks/:taskId`. Shell: T R(Tasks) S(run timeline) P(authority) D. Mascot: working.
- Purpose: run explorer for one task, including MCP form input, MCP App view and a durable MCP Task step.
- Regions: header (back to room, task meta + trace, title, Running 3/5, Pause, Cancel task); left run timeline; main MCP form + MCP App + next-step card; right authority panel.
- Features/controls: timeline steps (Read stock via mini-app · duration; Price list via MCP tool; Needs input via MCP form · waiting on requester; Render PDF durable MCP Task; Approval + send via Dewee approval) with done/current/pending styling; note "agent is not running while it waits"; MCP FORM widget (server name, "Not an Dewee approval", Quantity, Unit price, Deliver by, Payment select, Decline / Submit to task); MCP APP · sandboxed (supplier comparison bars, "Illustrative data", Open in side panel, footer "Cannot see your files… every button re-checks permission"); next step card (long-running MCP Task, survives close/network loss, "queued"); authority panel (acts for requester not whole room, readable resources, drafts vs send needs approval, budget used %, results destination, tool logs private to requester).
- Shown: running, waiting for input, queued durable step, pause/cancel available.
- Not drawn: provider error, unknown outcome/reconcile, cancelled, completed, form validation error, form declined, MCP App load failure/text fallback, revoked app, wrong requester view (other room members), side-panel MCP App mode.
- Entities: task, run steps/events, MCP server, elicitation form schema + response, MCP App resource, MCP Task handle, approval, authority snapshot (delegation, resources, budget), trace.
- Links: Main. In: Main (Open task), Search.

### 11 Review & accept — `DiffReview.dc.html`

- vi: "11 Nghiệm thu". Route: `/tasks/:taskId/review`. Shell: T R(Tasks) P(decision); no dock.
- Purpose: review an agent's code result with evidence and accept or request changes.
- Regions: header (back to session, task/agent/devbox meta, title, Ready for review), diff cards, evidence card; right decision panel.
- Features/controls: per-file diff with +/− counts, collapsed file "expand"; Evidence (pass test run with counts/time, pass typecheck, not run E2E "needs staging"); note to agent textarea; Request changes / Accept result; note "Accepting marks done and shares the PR link to the room. It does not merge."; seal preview; requested by / reviewers / trace.
- Shown: ready for review, evidence pass/not run.
- Not drawn: accepted state, changes requested, stale diff conflict, no permission to review, artifact unavailable.
- Entities: task, artifact (diff, files), evidence (checks), reviewers, PR link, decision.
- Links: WorkbenchChat, self (expand). In: Home, Workbench, WorkbenchChat.

### 12 Agent profile — `Agents.dc.html`

- vi: "12 Hồ sơ agent". Route: `/agents/:agentId`. Shell: T R(Agents) S(agent list) D.
- Purpose: understand one agent: purpose, outcomes, permissions, room behavior, budget, owner/version.
- Regions: side list (workspace agents with working/idle, partner agent with PARTNER tag, New agent); profile header (Message, Give a task); stat cards; two cards.
- Features/controls: stats Accepted · 30 days, First-pass accepted %, Cost per accepted task; "What it can do" (resource → allowed / asks first / never) + Change permissions; "How it works in rooms" (replies only when @mentioned, rooms, daily budget, model = workspace default), owner, version, history link → Audit.
- Shown: working/idle agents, partner agent, permission tiers.
- Not drawn: agent unavailable/AI outage, no permission to edit, empty roster, New agent flow, permission change review, model unavailable.
- Entities: agent (purpose, owner, version, model, budget, rooms, routing), permission set, outcome metrics, partner agent grant.
- Links: Agents ×3, Shared (partner agent), Thread (Message), Audit. In: Home, Main.

### 13 Knowledge — `Knowledge.dc.html`

- vi: "13 Tri thức". Route: `/knowledge?source=all|policies|catalog|room-files|private`. Shell: T R(Knowledge) S(source filters) D.
- Purpose: show what agents know and who can see it.
- Regions: side filters; header (Connect Drive, Add document); sources table; principle card.
- Features/controls: filters All sources / Policies & SOP / Product catalog / Room files / My private notes; table Source (type/sync), Visible to (workspace, room members, only you, shared room + partner reads), Used by (agents), Updated; footer "Agents answer from a source only for people who can open it. Search never shows a snippet you couldn't read."
- Shown: synced source, private source, partner-readable source.
- Not drawn: access denied, removed, index lag, sync error, empty knowledge, document preview/detail, Add document / Connect Drive flows.
- Entities: knowledge resource (type, ACL, sync state, updated), consumers (agents), connector.
- Links: Knowledge ×5 (filters). In: rail only.

### 14 Workbench TUI — `Workbench.dc.html`

- vi: "14 Workbench TUI". Route: `/rooms/:roomId?workbench=:boxId/:sessionId` (right sidebar) or `/workbench/:boxId/:sessionId`. Shell: T R(Workbench), forced dark, no dock.
- Purpose: private DevBox terminal session in the right sidebar next to the room.
- Regions: room column (header, messages incl. agent result widget, composer); Workbench sidebar (header, session tabs, terminal, status line).
- Features/controls: room message from code agent "Fix found · 1 file changed · tests passed" with Review diff / Open in Workbench; Workbench header (devbox name · gVisor · region tag, attached · lease generation, Detach, Close); session tabs (claude · TUI active, codex · Chat → board 15, bash, New session); terminal output (reading files, finding, diff lines, test pass, interactive y/N prompt for staging migration, cursor); status line (cols×rows, "Your credentials · not shared with the room"), Interrupt ⌃C, Share result to room.
- Shown: attached session, running output, interactive prompt.
- Not drawn: sleeping box + wake progress, no backend/unsupported, no access, reconnecting, detached, lease lost/generation fenced, high-output truncation, resize, maximize/pop-out, observer vs controller indicator, terminate vs cancel vs sleep distinctions (UX.md).
- Entities: devbox (isolation, region, resources), session (runtime, mode, lease generation, controller), PTY stream, artifact/share.
- Links: DiffReview, WorkbenchChat. In: Main (room list and header), WorkbenchChat.

### 15 Workbench chat — `WorkbenchChat.dc.html`

- vi: "15 Workbench chat". Route: `/workbench/:boxId/:sessionId?mode=chat`. Shell: T R(Workbench) S(sessions), forced dark, no dock.
- Purpose: structured coding-agent chat (typed runtime events, not parsed terminal) with command approvals and artifacts.
- Regions: side (sessions with TUI/CHAT tags and attached/needs you/detached; DevBox resource card); main (session header, events, composer).
- Features/controls: session list; DevBox card (vCPU, memory, disk %, idle sleep policy, usage bar); header "STRUCTURED CHAT · Typed runtime events…", Terminal view link; user instruction; tool event log (read, edit with +/−, test pass); CommandApprovalCard (exact git push + PR command, credential owner, network allowlist, Run once / Allow for this session / Deny); ARTIFACT row (diff summary, Review →); composer with ⌘↵.
- Shown: needs-you approval, detached session, artifact ready.
- Not drawn: runtime unsupported mode, resume unsupported, cancel in progress, approval denied/expired, devbox sleeping, quota exceeded.
- Entities: devbox, session (runtime adapter), runtime events (tool calls, deltas), command approval (scope: once/session), artifact, quotas.
- Links: Workbench ×3, WorkbenchChat, DiffReview. In: Workbench, DiffReview.

### 16 Mini-app store — `AppStore.dc.html`

- vi: "16 Kho mini-app". Route: `/apps?tab=discover|official|community|installed&cat=`. Shell: T R(Apps) D. Mascot: featured.
- Purpose: discover and add official, community and MCP App mini-apps.
- Regions: header (Build a mini-app), tabs + search, category chips, featured banner, card grid, trust footnote.
- Features/controls: tabs Discover / Official / Community / Installed 6; search; categories (sales, warehouse & shipping, accounting, marketing, dev tools, widgets); featured official app (See details); cards with icon, trust badge, description, status (Installed · version / install count / by publisher / from MCP server version), actions Open / Add / Manage; footnote on official review vs community signing and admin approval.
- Shown: installed, available, community, MCP App.
- Not drawn: incompatible, missing dependency, revoked, install pending admin, search no results, offline catalog, catalog unavailable (registry not configured).
- Entities: catalog entry (id, publisher, trust tier, version, compatibility, install state, category), install counts (DEMO), MCP-derived apps.
- Links: AppSDK, AppDetail ×5, AppInstall ×5, Plugins. In: AppDetail, Compact, Home, NewRoom, Onboarding, Search (+ dock/rail).

### 17 Official mini-app detail — `AppDetail.dc.html`

- vi: "17 Chi tiết mini-app official". Route: `/apps/:appId`. Shell: T R(Apps) D.
- Purpose: inspect an installed official app: surfaces it contributes, data access, versions, rollback.
- Regions: back link, header (icon, title, trust, version, reviewed, compatible hosts, Settings, Add to rooms), previews (dock panel, message widget), Contributes and Data & access cards.
- Features/controls: dock panel preview (orders with needs reply/shipped/refund asked); message widget preview (refund request, agent draft, Edit reply, Approve refund); Contributes (DOCK, WIDGET, PIN, INBOX, AGENT TOOL); Data & access (connected sources, refunds "always ask", rooms, current version "latest", previous version Roll back).
- Shown: installed, connected, version history.
- Not drawn: disable/uninstall, failed activation keeps previous version, update available with permission diff, not installed state, Settings page.
- Entities: app manifest, contributions, connections, policy (always ask), room bindings, versions.
- Links: AppStore. In: AppStore.

### 18 Community install review — `AppInstall.dc.html`

- vi: "18 Xem xét cài app cộng đồng". Route: modal `/apps/:appId/install`. Shell: T R(Apps) D.
- Purpose: admin/user reviews a community package before install: provenance, contributions, permissions, scope.
- Regions: floating review card (header, two columns, footer).
- Features/controls: header (icon, COMMUNITY, publisher, version, "digest verified", "signed by publisher · not reviewed by dewee", Close); "Adds to Dewee" (DOCK panel width, WIDGET, COMMAND /wiki, AGENT TOOL wiki_search/wiki_save "saving asks first"), isolation note; "Will be able to" checkboxes (read messages where command used, write wiki pages, optional read all room messages flagged), Network allowlist domain, "Who can use it" scope select (one room / whole workspace); footer (pinned version, updates asking for more access wait for admin, remove any time, data deleted after 30 days), Cancel, Install for {room}.
- Shown: pre-install review with optional permission off.
- Not drawn: digest mismatch / unsigned, incompatible, install in progress, failure + rollback, non-admin "request access" path (board 08 shows request), permission diff on update.
- Entities: package (id, version, digest, signature, publisher), contributions, permission requests, network allowlist, scope, retention.
- Links: none in content. In: AppStore, Home, Inbox, States (+ dock AgentWiki).

### 19 Message widget catalog — `Widgets.dc.html`

- vi: "19 Danh mục widget tin nhắn". Route: `/apps/widgets` (developer/reference) or design-system story. Shell: T R(Apps) D.
- Purpose: show the built-in typed widget catalog agents render from JSON.
- Regions: header (Widget SDK), explainer, 3-column widget grid, snapshot vs live card.
- Features/controls: widgets TABLE, CHART (7-day bars), FORM (field + Submit), CHECKLIST, CALENDAR (week), BOARD (To do/Doing/Done), FILE (pages, size, "scanned · clean", Preview), METRIC (value + delta chip), STATUS (connected / token expired + Reconnect); "Snapshot vs live" explainer with "Live · pinned" and "Snapshot · time" pins.
- Shown: each widget populated; scanned-clean file; expired connection.
- Not drawn: widget render error / text fallback, action denied, file scanning/blocked, stale live widget.
- Entities: widget schema per type, action bindings, snapshot vs live source.
- Links: AppSDK, Onboarding. In: **none** (orphan board).

### 20 Build a mini-app — `AppSDK.dc.html`

- vi: "20 Làm mini-app". Route: `/apps/developers` (or docs site). Shell: T R(Apps) D. Board height 1000.
- Purpose: developer entry: manifest, surfaces, UI options, local preview and publish path.
- Regions: header (Docs, New mini-app), manifest card, surfaces + "three ways to ship UI" cards, local preview card with stepper.
- Features/controls: manifest example (id, version, renderer isolated-app, contributes dock/widgets/commands/agentTools, permissions room/network, fallbackText) with "valid" chip; surfaces `dock`, `message.widget`, `room.pin`, `composer.command`, `inbox.card`, `settings.section`; UI modes CATALOG (JSON props), ISOLATED APP (sandboxed HTML/JS + SDK), MCP APP; local preview via a dev CLI with hot reload "against test data only"; stepper Validate ✓, Sign ✓, Submit to community (current), dewee review (for Official).
- Shown: valid manifest, partial publish progress.
- Not drawn: invalid manifest errors, signing failure, submission rejected, dev mode toggle/security warning.
- Entities: manifest schema, contribution points, renderer types, signing identity, submission state.
- Links: none. In: AppStore, Widgets.

### 21 Connectors & MCP — `Plugins.dc.html`

- vi: "21 Kết nối & MCP". Route: `/settings/connectors`. Shell: T R(**Apps**) D — but reached from Settings side nav (inconsistent).
- Purpose: manage services agents can reach: MCP servers, Dewee channels, legacy servers; conformance; import portable packages.
- Regions: header (Import package…, Add MCP server), connector cards, Conformance table, import card.
- Features/controls: connector cards (MCP server version + "on", capability summary Tools/Forms/App/Tasks; Dewee channel "reconnect" with token expired + paused tasks; legacy-protocol MCP server "Tools only"); Conformance table (server × protocol modern/legacy × Tools/Forms/Apps/Tasks verified / not offered); Import an Agent Plugin package (Claude/Codex plugins import skills + MCP servers; hooks and vendor credentials never imported), Choose file.
- Shown: on, reconnect-needed, legacy limited, conformance verified/not offered.
- Not drawn: Add MCP server flow (auth, discovery), import compatibility report (component-level), unsupported component list, server error/unreachable, revoke/disable, OAuth handoff.
- Entities: MCP server registration (protocol version, capabilities, auth), channel connection, conformance results, plugin package + compatibility report.
- Links: none. In: AppStore (Manage), Settings side nav (×6 admin boards).

### 22 Computer Use · devices & consent — `Devices.dc.html`

- vi: "22 Computer Use · thiết bị & xin quyền". Route: `/devices`. Shell: T + global control status bar, R(Devices), right consent dialog; no dock.
- Purpose: Computer Use preview (off by default): modes, enrolled devices, and trusted consent for a scoped grant.
- Regions: global status bar under topbar; main (modes, devices); right floating native consent dialog.
- Features/controls: status bar (role=status: agent is using an app on a named device, background, window, time left, Take over, Stop now ⌘⇧.); mode cards A Collaborative (active), B Delegated (→ board 23), C Agent's own desktop · later (→ board 23); devices (macOS: screen + accessibility allowed, broker version, "1 active grant", Grants; Windows: enrolled, no grants, last seen, offline; Linux GNOME: browser and files only, desktop control unsupported, limited); "Screenshots are not recorded"; consent dialog ("Dewee · on this computer", agent wants to fill a form in a browser tab: For task, Only tab, Can, Cannot, Duration 15 min then asks again; Watch only checkbox; Don't allow / Allow 15 min; "Agents cannot approve this for you. Stop … even offline").
- Shown: active grant, offline device, unsupported/limited OS, pending consent.
- Not drawn: enroll device flow, revoke grant confirmation, grant expired, broker missing, permission (OS) not granted, emergency stop result, web/PWA unavailable explanation.
- Entities: device (OS, compositor, broker version, OS permissions, last seen), grant (agent, task, target, actions, duration, observe vs control), active control session, activity log.
- Links: ControlModes ×2. In: rail only.

### 23 Mode B delegated · C isolated — `ControlModes.dc.html`

- vi: "23 Chế độ B giao quyền · C cách ly". Route: `/devices/modes` (sections). Shell: T R(Devices); no dock.
- Purpose: explain and operate delegated foreground control (B) and isolated cloud desktop (C, later).
- Regions: two sections side by side.
- Features/controls: Mode B consent card (control mouse and keyboard for a browser form; chips app only, 10 min, no passwords/payments; Not now / Hand over); active control card ("Agent has control", time left, "Move the mouse or press any key to take back control. Held keys are released.", Pause, Stop ⌘⇧.); auto-stop conditions (screen lock, network drop, window change). Mode C: desktop instance (running, region, vCPU), watch-only live view, task step, Pause, Stop & delete; policy card (lifetime deleted after task, network portal only, your files & logins none, cost so far / cap).
- Shown: consent pending, agent in control, isolated desktop running.
- Not drawn: takeover result, paused, stopped, cost cap reached, desktop provisioning, failure.
- Entities: delegated control grant (app, duration, exclusions), input lease, isolated desktop (lifecycle, network policy, cost), task step.
- Links: none. In: Devices.

### 24 Shared room + approvals — `Shared.dc.html`

- vi: "24 Phòng chung + phê duyệt". Route: `/rooms/:roomId` (shared variant). Shell: T R(Chat) P(room permissions) D.
- Purpose: cross-company room with partner people/agents, and per-room agent approval policy.
- Regions: header (owner + partner org, Partner settings), cross-company banner, timeline; right panel permissions + approval policy.
- Features/controls: banner (people from another company, owner's retention applies, their agents see only this room); messages with org tags (own org vs partner org), partner agent status widget (WIDGET · STATUS); permissions (partner approved by both owners, partner agents reply when mentioned, files to partner blocked, mini-apps visible to partner), End sharing (destructive); "When should agents ask?" radios Every action / Once per task / By risk (recommended, checked) with explanations; "Your admin set the upper limit. Nobody here, agents included, can allow more."
- Shown: active bilateral share, blocked files.
- Not drawn: share pending partner approval, revoked/ended, policy conflict denial, partner offline, end-sharing confirmation.
- Entities: shared room (owner workspace, partner workspace, policy epoch), partner principals/agents, room approval policy, admin ceiling.
- Links: PartnerInvite. In: Agents, Home, Main, Settings side nav "Agent approvals" (×6 admin boards).

### 25 Invite partner — `PartnerInvite.dc.html`

- vi: "25 Mời đối tác". Route: `/settings/partners/invite`. Shell: T R(Settings) S(settings nav: Partners). No dock.
- Purpose: 3-step wizard to propose a cross-company share.
- Regions: settings side nav; floating wizard card.
- Features/controls: stepper 1 Partner (done) / 2 What to share (current) / 3 Their approval; Partner workspace field (workspace, cloud, verified domain); Share radio One room (new) / Direct messages between named people; They can / They cannot lists; retention + "copies they already saw stay with them"; Back / Send request to their owner.
- Shown: step 2.
- Not drawn: partner not found/unverified, request pending, declined, policy denied by either side, DM scope selection.
- Entities: partner workspace (issuer, verified domain), share proposal (scope, capabilities, retention), approval request.
- Links: settings nav ×7. In: Shared, settings nav.

### 26 Members & roles — `Members.dc.html`

- vi: "26 Thành viên & vai trò". Route: `/settings/members`. Shell: T R(Settings) S(settings nav). No dock.
- Purpose: manage workspace people and roles.
- Regions: header (count of people and agents, Invite people), members table, removal consequence card.
- Features/controls: table Name (avatar, e-mail), Role (Owner fixed; Admin/Member select), Status (active / pending / removed), actions (more menu, Resend invite); note "Removing someone signs them out everywhere, ends their devbox sessions, and pauses their agents' tasks for an owner to reassign."
- Shown: active, pending invite, removed.
- Not drawn: invite dialog, remove confirmation (precise name/scope), last-owner protection, insufficient role (read-only view), role change failure.
- Entities: member (principal, role, status, invited at, removed at), invites.
- Links: settings nav ×7. In: settings nav.

### 27 Audit log — `Audit.dc.html`

- vi: "27 Nhật ký kiểm toán". Route: `/settings/audit`. Shell: T R(Settings) S(settings nav). No dock.
- Purpose: every attempt (not just successes) with result and trace.
- Regions: header (Export CSV), filter chips + free filter, table, retention note.
- Features/controls: filters All / Allowed / Blocked / Cancelled / Unknown outcome; filter input (trace id, person, agent, mini-app); table Time, Who ("X for Y"), Action (typed op → target), Result (allowed · approved by, allowed, blocked · outside grant, blocked · denied by, unknown outcome · re-checked), Trace; note: no message text/secrets/screenshots stored, kept 1 year, same records in CLI and admin console.
- Shown: allowed, blocked, denied, unknown outcome.
- Not drawn: empty, loading/pagination, export in progress/failed, no permission.
- Entities: audit event (time, actor chain, operation, target, result, approver, trace id), retention.
- Links: settings nav ×7. In: Agents (history), settings nav.

### 28 Usage & budget — `Usage.dc.html`

- vi: "28 Sử dụng & ngân sách". Route: `/settings/usage`. Shell: T R(Settings) S(settings nav). No dock.
- Purpose: spend vs accepted outcomes, budgets and caps.
- Regions: header (period select), 4 stat cards, spend-by-consumer bars, limits card, illustrative note.
- Features/controls: stats Accepted tasks, Cost per accepted, Spent / cap, Failed or retried; bars per agent, DevBox compute, community mini-apps; Limits (monthly cap Edit, per agent per day Edit, "At 100%: pause agents · humans keep chatting"); "Illustrative numbers in this preview".
- Shown: under cap.
- Not drawn: near/over cap warnings, paused agents, no billing permission, data unavailable.
- Entities: usage aggregates, cost per accepted, budget caps, enforcement policy.
- Links: settings nav ×7. In: settings nav.

### 29 Settings — `Settings.dc.html`

- vi: "29 Cài đặt". Route: `/settings/account`. Shell: T R(Settings) S(settings nav: Account & appearance). No dock. Board height 1000.
- Purpose: personal appearance, privacy on this device, sessions, app updates, sign out.
- Regions: settings side nav (Account & appearance, Members & roles, Agent approvals, Usage & budget, Audit log, Partners, Connectors & MCP); main sections.
- Features/controls: Appearance (Theme segmented System/Paper/Lamplight, Language select Tiếng Việt/English, Density Comfortable/Compact, Drum ornament in empty states toggle, Reduce motion toggle); Privacy & this computer (Keep history for offline reading, encrypted with OS keychain, cleared on sign-out; Local cache size + Clear; Anonymous crash reports, never content); Sessions (this device current, another device with Sign out); Update card (version, signed by publisher, pilot channel, checked today, Release notes, Restart to update); Sign out of this account (destructive).
- Shown: update available, current session.
- Not drawn: secure store unavailable, update rejected/signature failure, web/PWA variant (no OS keychain; service-worker update), clear-cache confirmation, sign-out confirmation, server/account section (UX.md lists server, accounts, notifications, diagnostics).
- Entities: preferences (local), cache, crash-report consent, sessions, update channel/version.
- Links: settings nav ×7. In: settings nav.

### 30 System states — `States.dc.html`

- vi: "30 Trạng thái hệ thống". Route: none (state catalog; stories). Shell: T R(Home) — no dock. Mascots: lost access, quiet/expired, greeting.
- Purpose: canonical non-happy-path states.
- Regions: 2-column grid of state cards + toast stack.
- Features/controls: Offline banner ("Reconnecting in 4s · keep writing", Retry) with queued message ("Not sent yet · sends when online") and failed message (Retry / Delete); access removed ("admin removed you at time; history cleared from this computer", Your rooms, Ask {admin}); session ended (unsent messages kept, Sign in with Dewee); agent failed (couldn't reach AI provider, "Nothing was sent. People keep chatting. Retrying twice, then asking you.", Retry now, Cancel task, trace); mini-app paused (new version wants more access, keeps running previous version until admin decides, Review); empty "No tasks yet" (Templates, New task); toasts (Sent + Undo 5s; Task done + Open; "Toasts never steal focus. Destructive ones offer real undo.").
- Shown: offline, queued, failed send, revoked access, expired session, agent failure, extension permission escalation, empty, toasts.
- Not drawn: loading skeleton, conflict (stale), unsupported server version, rate limited, maintenance, degraded with last-updated time.
- Entities: connection state, outbox, membership revocation, session, run error, extension version state.
- Links: States ×2, Main, Login, AppInstall, Inbox. In: Home.

### 31 Narrow window 390 — `Compact.dc.html`

- vi: "31 Cửa sổ hẹp 390". Route: responsive layout (≤ 390px), not a route. Shell: compact (bottom bar). No topbar/rail/dock.
- Purpose: show docked narrow-window / phone-width layout: rail becomes bottom bar; mini-apps open as sheets.
- Regions: explainer column; phone frame 1 (Inbox); phone frame 2 (room + mini-app sheet).
- Features/controls: Inbox (count chip; APPROVAL Deny/Approve; QUESTION two answers; RESULT Open/Accept); bottom nav Home / Chat / Inbox (active) / Mini-apps / Search; room view (Back, room name, Mini-apps button, pin strip, messages with task widget, mini-app sheet with OFFICIAL badge and a stock row).
- Shown: populated compact inbox and room.
- Not drawn: 768/1024 breakpoints, compact composer, offline banner, safe-area/PWA install, keyboard overlap, ⌘K on touch.
- Entities: same as boards 04 and 08.
- Links: Home ×2, Main, Inbox, AppStore, Search, self. In: **none** from other boards.

### 32 Brand & tokens — `Tokens.dc.html`

- vi: "32 Thương hiệu & token". Route: none (design-system reference / Storybook). No shell. Board height 1000.
- Purpose: brand lockups, mascot moods, ornament, palette, type and component swatches (source for §1).
- Regions: header, tile band, 3 cards (lockups, mascot moods, drum ornament), palette sections (paper & ink; accent, marks, state), type specimen, component row.
- Features/controls: logo lockup + app icon 64/32/16 ("one mark across web, desktop and mobile"); mascot moods greeting/working/support/featured/quiet-expired/lost access with rule "One mascot per screen, never in agent messages"; drum paper (bronze) vs lamplight (gold) + tile band rule; swatches paper, paper-2, paper-3, surface, ink, ink-2, ink-3, rule, iris, iris-soft, bronze, seal, success, warning, danger, highlight; type specimens incl. Vietnamese diacritics and VND currency format; components Primary / Secondary / Accept / Destructive buttons, Running chip, OFFICIAL · DEWEE / COMMUNITY / MCP APP trust, SHARED tag, seal.
- Shown: reference only. Links: self. In: none.

---

## 3. Feature matrix

Board key: 01 `Login`, 02 `Onboarding`, 03 `Home`, 04 `Main`, 05 `Thread`, 06 `Search`, 07 `NewRoom`, 08 `Inbox`, 09 `Tasks`, 10 `McpTask`, 11 `DiffReview`, 12 `Agents`, 13 `Knowledge`, 14 `Workbench`, 15 `WorkbenchChat`, 16 `AppStore`, 17 `AppDetail`, 18 `AppInstall`, 19 `Widgets`, 20 `AppSDK`, 21 `Plugins`, 22 `Devices`, 23 `ControlModes`, 24 `Shared`, 25 `PartnerInvite`, 26 `Members`, 27 `Audit`, 28 `Usage`, 29 `Settings`, 30 `States`, 31 `Compact`, 32 `Tokens` (each `.dc.html`).

One row per feature. Capability names are **proposed generic names** (`area.verb`), not existing routes; `local:*` means client-only state with no server call. Status per §0 legend. Gate per §0; `UNASS (Rxx)` = no MVP gate or follow-up owns it yet (see §5.3). Board numbers refer to §2.

### 3.1 Shell (present on many boards)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| S01 | shell (28) | Brand → Home | local:router | G0 | LIVE |
| S02 | shell | Workspace switcher (name + region, ▾) | workspace.list, workspace.switch (cell routing) | G2 (R04, R36) | GATED |
| S03 | shell | `DEMO DATA` chip whenever fixtures render | local:fixture-mode flag | G0 | DEMO |
| S04 | shell | Search box → ⌘K palette | local:command-palette | G0 | LIVE |
| S05 | shell | Connection indicator (Connected / reconnecting) | realtime.connection.state | G1 (R10 at G3) | LIVE |
| S06 | shell | Notifications bell → Inbox | inbox.count | G4 (R09) | GATED |
| S07 | shell | Signed-in avatar (account menu not drawn) | auth.session.current | G1 (R01) | LIVE |
| S08 | shell | Rail: Home, Chat, Inbox (badge), Tasks, Agents, Knowledge, Workbench, Apps, Devices, Settings | local:router + per-item capability visibility | G0 | LIVE |
| S09 | not drawn (req.) | Rail items hidden/explained when capability absent (Workbench, Devices, Apps); required by AGENTS.md, no board draws it | capabilities.negotiate | G0 | GATED |
| S10 | shell (17) | Mini-app dock (official monograms, community icons with badge, Add) | extensions.installed, local:panel-host | UNASS (R03, R13) | DARK |
| S11 | 30/all | Toasts with Undo / Open, never steal focus | local:toast | G3 | LIVE |
| S12 | 31 | Compact layout: bottom bar (Home, Chat, Inbox, Mini-apps, Search), sheets | local:responsive | G0 (R02) / G7 PWA | LIVE |

### 3.2 Start (01–03)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| A01 | 01 | Choose Dewee Cloud vs self-hosted | local:server-profile | G1 | LIVE |
| A02 | 01 | Server address check: found, version compatibility, SSO method | server.discover (capability handshake) | G1 | GATED |
| A03 | 01 | Private-CA certificate disclosure + "trust for this server only" | local:tls-trust-exception | G1 (security review) | DARK |
| A04 | 01 | Continue with company SSO (desktop: system browser PKCE; web: BFF session) | auth.sso.begin, auth.desktop.exchange, auth.web.session | G1 (R01, R33) | LIVE |
| A05 | 01 | Waiting-for-browser card: reopen, cancel, expiry countdown, auto-return | auth.sso.status, local:deeplink | G1 | GATED |
| A06 | 01 | Stored accounts list with Switch (per-account cache and keys) | local:account-store (OS secure storage) | G2 (R36) | GATED |
| A07 | 01 | Admin preset server via config/MDM | local:managed-config | UNASS (R28) | GATED |
| A08 | 01 | "Can't reach your server" help, unsupported features hidden | capabilities.negotiate | G1 | LIVE |
| A09 | 02 | Signed-in step summary | auth.session.current | G2 | LIVE |
| A10 | 02 | Create workspace (name, data region) with idempotent retry | workspace.create (idempotency key), entitlements.regions | G2 (R34) | LIVE |
| A11 | 02 | Join with invite ("1 invite waiting") | invites.list, invites.accept | G2 (R34) | LIVE |
| A12 | 02 | Setup Concierge conversation, resume on any device, readiness n/5 | concierge.state, concierge.next_step, concierge.message | G2 (R35) | LIVE |
| A13 | 02 | Provider connected, verified with test call, key in vault | concierge.step (provider verify) | G2 (R35) | LIVE |
| A14 | 02 | Teammates invited card | invites.create | G2 | LIVE |
| A15 | 02 | Connect customer channel (Zalo OA / Facebook Page) via secure handoff | concierge.step.complete, channel.connect (browser handoff) | G2 (R35) | GATED |
| A16 | 02 | Pick starter mini-apps → store | extensions.catalog | UNASS (R13) | GATED |
| A17 | 02 | Owner-only billing steps hidden for others | concierge.state (role-aware) | G2 | GATED |
| A18 | 03 | Greeting with count of items needing me | inbox.summary | G4 | LIVE |
| A19 | 03 | "Needs you" list (approval, question, review, blocked) | inbox.list | G4 (R16) | LIVE |
| A20 | 03 | "Agents at work" (activity, step progress, budget %) | runs.active, agents.budget | G4 (R14, R17) | GATED |
| A21 | 03 | "Accepted this week" seal, count, median time to accept | metrics.acceptance | UNASS (PRD success metrics) | DEMO |
| A22 | 03 | "Today" calendar from calendar mini-app | extension data (calendar) | UNASS (R13) | DEMO |
| A23 | 03 | Rooms with activity (task chip, unread, SHARED) | rooms.list (unread) | G3 | GATED |
| A24 | 03 | Suggested mini-apps → install review | extensions.catalog.suggest | UNASS (R29) | DEMO |

### 3.3 Conversation (04–07, 24 room parts in 3.7)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| C01 | 04 | Room list with task chip, unread count, SHARED tag, New room | rooms.list, read.cursor | G3 (R05) | GATED |
| C02 | 04 | Direct list with presence dot | dms.list, presence | G3 (R06, R09) | GATED |
| C03 | 04 | Agent list with working/idle status | agents.list, runs.active | G4 (R14) | LIVE |
| C04 | 04 | Setup progress card in sidebar → Concierge | concierge.state | G2 | LIVE |
| C05 | 04 | Room header: members/agents count, visibility, routing rule | rooms.get | G3 / G4 (routing) | GATED |
| C06 | 04 | Header button Tasks (count for room) | tasks.list (room filter) | G4 (R15) | GATED |
| C46 | 04 | Header button Files (room files view not drawn) | attachments.list | G7 optional (R12) | GATED |
| C47 | 04 | Header link Workbench (opens right-sidebar DevBox) | devbox.capabilities, devbox.sessions | G6 (R20) | DARK |
| C07 | 04 | Pinned strip (live widget, note, mini-app page) | pins.list, pins.create | UNASS (R03) | GATED |
| C08 | 04 | Send/receive human messages, day divider, timeline | messages.send (client id), messages.sync (cursor) | G3 (R07, R10) | GATED |
| C09 | 04 | @mention agent → task assignment | mentions.route, tasks.create | G4 (R14) | GATED |
| C10 | 04 | Agent message "for {requester}" scoping | run.projection (requester scope) | G4 | GATED |
| C11 | 04 | TaskWidget: steps, Running n/m, Open task, trace link | tasks.get, runs.events, traces.link | G4 (R15, R17) | LIVE |
| C12 | 04 | Stop agent run from widget | runs.cancel | G4 (R17) | LIVE |
| C13 | 04 | Trusted approval card: decider-only, action, attachment, amount, expiry | approvals.get, approvals.decide (recheck at execution) | G4 (R16) | LIVE |
| C14 | 04 | Approval "Edit draft" | approvals.amend / draft.update | G4 | GATED |
| C15 | 04 | Built-in chart widget with snapshot time, source | widgets.render (typed JSON) | UNASS (R03, R47) | GATED |
| C16 | 04 | Widget Pin / Open live | pins.create, widgets.live | UNASS (R03) | GATED |
| C17 | 04 | Community mini-app card in message (version, Open, sandbox footer) | extensions.render (isolated) | UNASS (R13, R29) | DARK |
| C18 | 04 | Pending send "Sending… will retry if offline" | local:outbox, messages.send idempotent | G3 (R07, R10) | GATED |
| C19 | 04 | Composer: text, Enter to send, placeholder hints | messages.send, local:drafts | G3 | GATED |
| C20 | 04 | Composer chip @ Agent | agents.list (room) | G4 | GATED |
| C21 | 04 | Composer chip / Task | tasks.create | G4 | GATED |
| C22 | 04 | Composer chip Mini-app (/ command) | extensions.commands | UNASS (R03, R47) | DARK |
| C23 | 04 | Attach (disabled "off in pilot") | attachments.upload, attachments.scan | G7 optional (R12) | GATED |
| C24 | 04 | Mini-app panel host (open in window, close, 340px) | local:panel-host, extensions.session | UNASS (R03) | DARK |
| C25 | 04 | Official stock app content (tabs, search, table, low-stock alert) | extension data | UNASS | DEMO |
| C26 | 04 | Panel Pin to room / Share in chat | pins.create, messages.send (widget) | UNASS (R03) | DARK |
| C27 | not drawn (req.) | Ask Super Agent, streamed answer, reopen history, interrupted-stream recovery (G1 core journey; no board draws a streaming answer) | chat.agent.stream, chat.history, chat.resume | G1 | LIVE |
| C28 | 05 | DM list incl. agent DM and group DM | dms.list | G3 (R06); agent DM G1 | GATED |
| C29 | 05 | New message → create DM | dms.create (exact participants) | G3 (R06) | GATED |
| C30 | 05 | Presence "Active now", privacy "only you two" | presence | G3 (R09) | GATED |
| C31 | 05 | Thread summary link and thread side panel | threads.list, threads.reply | G3 (R08) | GATED |
| C32 | 05 | Seen by / edited markers | read.receipts, messages.edit | G3 (R07, R08) | GATED |
| C33 | 05 | Typing indicator | presence.typing | G3 (R09) | GATED |
| C34 | 05 | "Also send to DM" from thread | threads.reply (broadcast flag) | G3 | GATED |
| C35 | 05 | Agent table widget in thread | widgets.render | UNASS (R03) | GATED |
| C36 | 06 | Global search with scopes and highlighted snippets | search.query (ACL-filtered) | UNASS (R11) | GATED |
| C37 | 06 | "Only shows what you can open" | search.query ACL recheck | UNASS (R11) | GATED |
| C38 | 06 | Commands group (agent command `/quote`) | commands.list (agent/extension) | G4 | GATED |
| C39 | 06 | Keyboard: ↑↓, ↵ open, ⌘↵ side panel, esc | local:command-palette | G0 | LIVE |
| C40 | 07 | Create room: name, private/workspace | rooms.create | G3 (R05) | GATED |
| C41 | 07 | Add people (entity picker) | members.search, rooms.invite | G3 (R05) | GATED |
| C42 | 07 | Add agents with mode (when @mentioned / coordinator) | rooms.agents.set, routing.policy | G4 (R14) | GATED |
| C43 | 07 | Agent turn cap display (per room per day) | routing.limits | G4 | GATED |
| C44 | 07 | Room mini-apps list + Add | rooms.extensions.set | UNASS (R13) | DARK |
| C45 | 07 | Bridge to an external channel group (two-way) | channel.bridge | UNASS (not in PRD) | DARK |

### 3.4 Work & approvals (08–11)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| W01 | 08 | Inbox tabs Needs me / Waiting on others / Done with counts | inbox.list (filters) | G4 (R16) | LIVE |
| W02 | 08 | Approval card with expiry → trusted approval detail | approvals.get, approvals.decide | G4 (R16) | LIVE |
| W03 | 08 | Question card with inline answers, asked only me | interactions.respond | G4 (R16) | LIVE |
| W04 | 08 | Result card: Request changes / Accept result | tasks.accept, tasks.request_changes | G4 (R15) | LIVE |
| W05 | 08 | Mini-app access request (admin decides) | extensions.access_requests | UNASS (R13) / G5b | DARK |
| W06 | 08 | Blocked: channel token expired, owner-only Reconnect | channel.status, concierge.step | G2 (R35) | GATED |
| W07 | 08 | Resolved history with seal, denied rows | inbox.history | G4 | LIVE |
| W08 | 08 | Undo acceptance within window | tasks.accept.revert (time-boxed) | G4 | GATED |
| W09 | 08 | Notification preferences (5 categories) | notifications.prefs | G3 (R09) | GATED |
| W10 | 08 | Quiet hours with security/device exceptions | notifications.quiet_hours | G3 (R09) | GATED |
| W11 | 08 | Private previews hidden on lock screen | local:notification-privacy | G3 (R09) | LIVE |
| W12 | 09 | Board columns by waiting-on / running / review / accepted | tasks.list (grouped) | G4 (R15) | LIVE |
| W13 | 09 | Filters Mine / All rooms, Board · List | tasks.list (scope), local:view | G4 | LIVE |
| W14 | 09 | New task | tasks.create, tasks.assign | G4 (R15) | GATED |
| W15 | 09 | Durable running task "survives restart" | mcp.tasks.get | G5b (R45) | GATED |
| W16 | 09 | Devbox-backed running task card | devbox.sessions | G6 / #11 | DARK |
| W17 | 09 | Inline Accept / Changes on review card | tasks.accept, tasks.request_changes | G4 | LIVE |
| W18 | 09 | Median time to accepted result, weekly count | metrics.acceptance | UNASS (PRD metrics) | DEMO |
| W19 | 10 | Task header: back to room, meta, trace, status n/m | tasks.get, traces.link | G4 (R17) | LIVE |
| W20 | 10 | Pause task | runs.pause (when supported) | G4 (R17) | GATED |
| W21 | 10 | Cancel task | runs.cancel | G4 (R17) | LIVE |
| W22 | 10 | Run timeline (done/current/pending, source per step) | runs.events (structured) | G4 (R17) | LIVE |
| W23 | 10 | MCP tool step (server, tool name) | mcp.tools.call (projection) | G5a (R42) | GATED |
| W24 | 10 | MCP form (schema fields, Decline / Submit to task, "not a Dewee approval") | mcp.elicitation.get/respond (MRTR) | G5a (R43) | GATED |
| W25 | 10 | Resume from waiting step after answer (agent idle while waiting) | mcp.elicitation durable resume | G5a (R43) | GATED |
| W26 | 10 | MCP App inline, sandboxed, illustrative data | mcp.apps.resource, local:app-bridge | G5a (R44) | GATED |
| W27 | 10 | MCP App "Open in side panel" | local:app-bridge (panel) | G5a (R44) | GATED |
| W28 | 10 | Durable MCP Task step (queued, survives close/network loss) | mcp.tasks.create/get/cancel | G5b (R45) | GATED |
| W29 | 10 | Authority panel: acts-for, resources, approval-gated actions | runs.authority (projection) | G4 (R16) | GATED |
| W30 | 10 | Budget used % for run | runs.budget | UNASS (PRD admin persona: budgets) | GATED |
| W31 | 10 | Results destination + tool logs private to requester | runs.visibility | G4 | GATED |
| W32 | 11 | Code diff per file with +/−, expand | artifacts.diff | #11 (R23) | DARK |
| W33 | 11 | Evidence list (tests, typecheck, not-run E2E) | artifacts.evidence | #11 (R23) | DARK |
| W34 | 11 | Note to agent + Request changes / Accept result | tasks.request_changes, tasks.accept | G4 (R15) | LIVE |
| W35 | 11 | Accept shares PR link to room, does not merge | artifacts.share, messages.send | #11 (R23) | DARK |
| W36 | 11 | Seal preview + reviewers + trace | tasks.reviewers, traces.link | G4 | GATED |

### 3.5 Agents, knowledge, DevBox (12–15)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| K01 | 12 | Workspace agent roster with status | agents.list, runs.active | G4 (R14) | LIVE |
| K02 | 12 | Partner agent entry (PARTNER) | federation.agents | #13 (R39) | DARK |
| K03 | 12 | New agent | agents.create | UNASS (R14) | DARK |
| K04 | 12 | Message agent (DM) | dms.create (agent) / chat.agent.stream | G1 / G3 | LIVE |
| K05 | 12 | Give a task | tasks.create (assignee agent) | G4 (R15) | GATED |
| K06 | 12 | Outcome stats (accepted 30d, first-pass %, cost per accepted) | metrics.agent | UNASS (PRD metrics) | DEMO |
| K07 | 12 | "What it can do" permission tiers (allowed / asks first / never) | agents.permissions.read | G4 (R14, R16) | GATED |
| K08 | 12 | Change permissions | agents.permissions.write | UNASS (R14) | DARK |
| K09 | 12 | Room behavior: reply rule, rooms, daily budget, model, owner, version, history | agents.get, agents.versions | G4 (R14) | GATED |
| K10 | 13 | Knowledge source table (source, visible to, used by, updated) | knowledge.list (ACL projection) | UNASS (R18) | LIVE |
| K11 | 13 | Source filters (policies, catalog, room files, private notes) | knowledge.list (filters) | UNASS (R18) | GATED |
| K12 | 13 | Partner-readable source | federation.resources | #13 (R39) | DARK |
| K13 | 13 | Add document | knowledge.create, attachments.upload | UNASS (R18, R12) | GATED |
| K14 | 13 | Connect Drive | connectors.connect (OAuth handoff) | UNASS (R18) | DARK |
| K15 | 13 | ACL principle: answers/snippets only for readers | knowledge ACL + search ACL | UNASS (R11, R18) | GATED |
| K16 | 14 | Workbench right sidebar beside room, close/maximize | local:sidebar, devbox.capabilities | G6 (R20) | DARK |
| K17 | 14 | DevBox header: isolation, region, attached, lease generation | devbox.get, devbox.lease | G6 (R19) | DARK |
| K18 | 14 | Detach session (does not stop) | devbox.sessions.detach | G6 (R20) | DARK |
| K19 | 14 | Session tabs (TUI / Chat / shell) + new session | devbox.sessions.list/create | G6 (R20) | DARK |
| K20 | 14 | Terminal PTY stream with interactive prompt | pty.attach (generation-bound ticket) | G6 (R21) | DARK |
| K21 | 14 | Interrupt ⌃C, size indicator | pty.signal, pty.resize | G6 (R21) | DARK |
| K22 | 14 | "Your credentials · not shared with the room" | devbox.session.visibility | G6 | DARK |
| K23 | 14 | Share result to room | artifacts.share | #11 (R23) | DARK |
| K24 | 14 | Code-agent result widget in room (Review diff, Open in Workbench) | tasks.result + artifacts.link | G4 / #11 | GATED |
| K25 | 15 | Sessions list with attached / needs you / detached | devbox.sessions.list | G6 | DARK |
| K26 | 15 | DevBox resources card (vCPU, memory, disk, idle sleep) | devbox.get, devbox.quotas | #11 (R19, R27) | DARK |
| K27 | 15 | Structured coding chat (typed runtime events) | runtime.structured (ACP/adapter) | #11 (R22) | DARK |
| K28 | 15 | Command approval: run once / allow for session / deny, credential + network scope | runtime.permission.respond | #11 (R22) | DARK |
| K29 | 15 | Artifact row → review | artifacts.list | #11 (R23) | DARK |
| K30 | 15 | Terminal view switch | local:router | G6 | DARK |

### 3.6 Mini-apps & extensions (16–21)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| X01 | 16 | Catalog tabs Discover / Official / Community / Installed | extensions.catalog (signed registry) | UNASS (R13, R29 → #14) | GATED |
| X02 | 16 | Catalog search and category chips | extensions.catalog.search | UNASS (R29) | GATED |
| X03 | 16 | Featured official app banner | extensions.catalog.featured | UNASS | DEMO |
| X04 | 16 | Install counts, publisher, trust badges | extensions.catalog (metadata) | UNASS (R29) | DEMO |
| X05 | 16 | Add / Open / Manage per card | extensions.install / local:router | UNASS (R13) | DARK |
| X06 | 16 | MCP App catalog entry from an MCP server | mcp.apps.list | G5a (R44) | GATED |
| X07 | 17 | App header: version, reviewed, compatible hosts | extensions.get | UNASS (R13) | GATED |
| X08 | 17 | Add to rooms | rooms.extensions.set | UNASS (R13) | DARK |
| X09 | 17 | App settings | extensions.settings | UNASS (R13) | DARK |
| X10 | 17 | Dock panel preview / message widget preview | extension data | UNASS | DEMO |
| X11 | 17 | Approve refund from app widget | extension action → approvals.decide | UNASS (R16) | DARK |
| X12 | 17 | Contributes list (DOCK, WIDGET, PIN, INBOX, AGENT TOOL) | extensions.manifest | G0 (R03 registry) | GATED |
| X13 | 17 | Data & access (connected sources, always-ask policy, rooms) | extensions.grants.read | UNASS (R13) | GATED |
| X14 | 17 | Version list + Roll back | extensions.rollback | G5b (R13) | DARK |
| X15 | 18 | Provenance: publisher, version, digest verified, signed, not reviewed | packages.inspect (digest, signature) | G5b (R46) | GATED |
| X16 | 18 | "Adds to Dewee" contribution list incl. command + agent tools | packages.inspect (components) | G5b (R46) | GATED |
| X17 | 18 | Permission checkboxes with optional extra access flagged | packages.permissions | G5b | DARK |
| X18 | 18 | Network allowlist display | packages.permissions (network) | G5b | GATED |
| X19 | 18 | Scope select (one room / whole workspace) | extensions.install (scope) | G5b | DARK |
| X20 | 18 | Install with version pin; scope-widening updates wait for admin | extensions.install, extensions.pin | G5b (R29) | DARK |
| X21 | 18 | Removal and 30-day data deletion note | extensions.uninstall (retention) | G5b | GATED |
| X22 | 19 | Built-in widget catalog: table, chart, form, checklist, calendar, board, file, metric, status | widgets.schema (typed JSON) | UNASS (R03, R47) | GATED |
| X23 | 19 | Widget actions re-checked against permissions | widgets.action → typed op | UNASS (R03) | GATED |
| X24 | 19 | File widget "scanned · clean", Preview | attachments.scan, attachments.preview | G7 optional (R12) | GATED |
| X25 | 19 | Snapshot vs live pinned widgets | pins.live, widgets.snapshot | UNASS (R03) | GATED |
| X26 | 20 | Manifest example + validation (valid chip) | extensions.manifest.validate | G0 (R03) | GATED |
| X27 | 20 | Contribution points (dock, message.widget, room.pin, composer.command, inbox.card, settings.section) | extension SDK contract | UNASS (R03, R47) | GATED |
| X28 | 20 | Three UI modes (catalog JSON, isolated app, MCP App) | extension renderer contract | UNASS (R03, R44) | GATED |
| X29 | 20 | Local preview with hot reload against test data | local:dev-mode | UNASS (R03) | DARK |
| X30 | 20 | Publish stepper: validate, sign, submit to community, official review | packages.sign, catalog.submit | UNASS (R29 → #14) | DARK |
| X31 | 21 | Connector cards (MCP server, Dewee channel, legacy server) with on/reconnect | mcp.servers.list, channel.status | G5a (R42) | LIVE |
| X32 | 21 | Add MCP server | mcp.servers.register (auth, discovery) | G5a (R42, R48) | DARK |
| X33 | 21 | Conformance table (protocol, tools/forms/apps/tasks verified / not offered) | mcp.servers.capabilities | G5a (R42, R48) | GATED |
| X34 | 21 | Legacy-protocol server limited to tools | mcp.negotiate (legacy) | G5a (R42) | GATED |
| X35 | 21 | Channel reconnect (token expired, tasks paused) | channel.connect | G2 (R35) | GATED |
| X36 | 21 | Import Agent Plugin package; no hooks or vendor credentials | packages.import, packages.report | G5b (R46) | DARK |

### 3.7 Computer Use & sharing (22–25)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| U01 | 22 | Global control status bar (agent, app, device, window, time left) | broker.control.status | #17 (R26) | DARK |
| U02 | 22 | Take over | broker.control.takeover | #17 / #18 | DARK |
| U03 | 22 | Stop now ⌘⇧. (works offline) | broker.stop (local) | #16 (R26) | DARK |
| U04 | 22 | Mode cards A collaborative / B delegated / C own desktop (later) | devices.capabilities | #12 (#17, #18, #19) | DARK |
| U05 | 22 | Device list (OS, OS permissions, broker version, last seen, offline) | devices.list | #16 (R24) | DARK |
| U06 | 22 | Device grants list | devices.grants.list/revoke | #16 (R24, R25) | DARK |
| U07 | 22 | Limited platform (browser/files only, compositor unsupported) | devices.capabilities | #15 / #16 | GATED |
| U08 | 22 | Trusted native consent: who, task, target tab, can/cannot, 15 min, watch-only | broker.consent, grants.create (server + local check) | #16 (R25) | DARK |
| U09 | 22 | Activity log, screenshots not recorded | devices.activity | #16 | DARK |
| U10 | 23 | Mode B consent (mouse+keyboard, app only, duration, exclusions) | broker.consent (foreground) | #18 (R26) | DARK |
| U11 | 23 | Agent has control: time left, user input takes back, Pause, Stop | broker.control.session | #18 | DARK |
| U12 | 23 | Auto-stop on lock, network drop, window change | broker.policy | #18 | DARK |
| U13 | 23 | Mode C isolated desktop: instance, watch-only live view, step, Pause, Stop & delete | desktops.isolated.* | #19 | DARK |
| U14 | 23 | Mode C policy: lifetime, network, no files/logins, cost vs cap | desktops.isolated.policy, usage | #19 | DARK |
| U15 | 24 | Shared room header (owner + partner org) and cross-company banner | federation.rooms.get | #13 (R38) | DARK |
| U16 | 24 | Org tags on people and partner agent | federation.principals | #13 (R37, R38) | DARK |
| U17 | 24 | Partner agent status widget | federation.agents, widgets.render | #13 (R39) | DARK |
| U18 | 24 | Room permissions (approved by both owners, files blocked, visible mini-apps) | federation.policy | #13 (R40) | DARK |
| U19 | 24 | End sharing | federation.rooms.end | #13 | DARK |
| U20 | 24 | Agent approval policy: every action / once per task / by risk; admin ceiling | approvals.policy (room / workspace) | UNASS (R16) | DARK |
| U21 | 25 | Partner invite wizard (partner, what to share, their approval) | federation.partners.propose | #13 (R38) | DARK |
| U22 | 25 | Partner workspace with verified domain | federation.partners.lookup | #13 (R37) | DARK |
| U23 | 25 | Share scope: one room / named DMs; can / cannot lists; retention | federation.share.scope | #13 (R38, R40) | DARK |

### 3.8 Admin (26–29)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| M01 | 26 | Members table: name, role, status | members.list | G2 (R34) | LIVE |
| M02 | 26 | Invite people | members.invite | G2 (R34) | LIVE |
| M03 | 26 | Resend pending invite | invites.resend | G2 | LIVE |
| M04 | 26 | Change role (Admin / Member) | members.role.set | UNASS (R05) | DARK |
| M05 | 26 | More menu (remove) with consequences: sign out everywhere, end devbox sessions, pause agent tasks | members.remove | G3 (R05) | DARK |
| M06 | 26 | Removed member row | members.list (history) | G3 | GATED |
| M07 | 27 | Audit table: time, actor chain, typed action, result, trace | audit.query | UNASS (R31, trace parity) | LIVE |
| M08 | 27 | Result filters incl. unknown outcome; free filter | audit.query (filters) | UNASS (R31) | GATED |
| M09 | 27 | Export CSV | audit.export | UNASS (R31) | GATED |
| M10 | 27 | Retention note; same records in CLI and admin console | audit parity | UNASS | GATED |
| M11 | 28 | Period select | usage.summary (period) | UNASS (PRD metrics) | GATED |
| M12 | 28 | Stats: accepted tasks, cost per accepted, spent/cap, failed or retried | usage.summary | UNASS (PRD metrics) | DEMO |
| M13 | 28 | Spend by agent / DevBox / community mini-apps | usage.breakdown | UNASS (PRD metrics; R27 covers DevBox compute only) | DEMO |
| M14 | 28 | Edit monthly cap / per agent per day | budgets.write | UNASS (PRD admin persona: budgets) | DARK |
| M15 | 28 | At 100%: pause agents, humans keep chatting | budgets.policy | UNASS (R14) | GATED |
| M16 | 29 | Theme System / Paper / Lamplight | local:prefs | G0 (R30) | LIVE |
| M17 | 29 | Language Tiếng Việt / English | local:prefs, i18n catalogs | G0 (R30) | LIVE |
| M18 | 29 | Density Comfortable / Compact | local:prefs | UNASS (R30) | LIVE |
| M19 | 29 | Drum ornament toggle | local:prefs | G0 | LIVE |
| M20 | 29 | Reduce motion | local:prefs | G0 (R30) | LIVE |
| M21 | 29 | Keep history for offline reading (OS keychain, cleared on sign-out) | local:encrypted-cache | G3 (R10) | GATED |
| M22 | 29 | Local cache size + Clear | local:cache | G3 (R10) | LIVE |
| M23 | 29 | Anonymous crash reports (no content) | diagnostics.consent | UNASS (R31) | GATED |
| M24 | 29 | Sessions list; sign out another device | auth.sessions.list/revoke | G1 (R01) | GATED |
| M25 | 29 | Update card: version, signer, channel, release notes, restart to update | update.check/apply (signed) | G7 (R28) | GATED |
| M26 | 29 | Sign out of this account (purge scoped cache, close connections) | auth.signout | G1 (R01) | LIVE |
| M27 | 25–29 | Settings side nav (7 items) | local:router | G0 | LIVE |

### 3.9 System states (30) and compact (31) and brand (32)

| ID | Board | Feature | Capability (proposed) | Gate | Status |
| --- | --- | --- | --- | --- | --- |
| Z01 | 30 | Offline banner with countdown + Retry; keep writing | realtime.connection.state, local:outbox | G3 (R10) | GATED |
| Z02 | 30 | Queued message "sends when online" | local:outbox | G3 (R10) | GATED |
| Z03 | 30 | Failed send with Retry / Delete | messages.send retry (same client id) | G3 (R07) | GATED |
| Z04 | 30 | Access removed: history purged locally, Your rooms, Ask admin | membership.revoked event, local:purge | G3 (R05) | GATED |
| Z05 | 30 | Session ended: unsent kept, Sign in again | auth.session.expired | G1 (R01) | LIVE |
| Z06 | 30 | Agent failed (provider unreachable), nothing sent, retry policy, Retry/Cancel, trace | runs.error, runs.retry | G4 (R14) | LIVE |
| Z07 | 30 | Mini-app paused: new version wants more access, older version keeps running | extensions.update.pending | G5b (R13, R29) | DARK |
| Z08 | 30 | Empty "No tasks yet" with Templates / New task | tasks.list, tasks.templates | G4 | GATED |
| Z09 | 30 | Toast Sent + Undo 5s (real undo) | messages.send delayed / undo | G3 | GATED |
| Z10 | 30 | Toast Task done + Open | tasks.events | G4 | GATED |
| Z11 | 31 | Compact inbox actions (Approve/Deny, answers, Accept) | same as W02–W04 | G4 / G7 PWA | LIVE |
| Z12 | 31 | Compact room with pin strip and task widget | same as C08, C11 | G3 / G4 | GATED |
| Z13 | 31 | Mini-app as bottom sheet | local:panel-host (sheet) | UNASS (R03) | DARK |
| Z14 | 32 | Tokens, type, ornaments, mascots, components | local:design-system | G0 | LIVE |

Status totals are intentionally not summarised as readiness: every row is NOT IMPLEMENTED and NOT TESTED in this repository.

---

## 4. Shared navigation map and i18n domains

### 4.1 Navigation map

Topbar (28 shell boards: all except 01, 02, 31, 32), left to right:

| Element | Target / behavior | Notes |
| --- | --- | --- |
| Brand (logo + "dewee") | Home (03) | |
| Workspace switcher `.ws` (name, region, ▾) | dropdown not drawn | must never show previous-tenant content during switch |
| `DEMO DATA` chip | tooltip "Sample business data for this preview" | fixture mode only |
| Search box "Search or run a command" + ⌘K | Search / command palette (06) | AGENTS.md: Cmd/Ctrl+K; Windows/Linux need Ctrl glyphs |
| Connection status ("Connected" + live dot) | none | offline variant only on 30 |
| Bell (aria "Notifications") | Inbox (08) | duplicates rail Inbox; no notification popover drawn |
| Avatar (aria "{name}, signed in") | none | account menu (switch account, sign out) not drawn |

Rail (28 shell boards; 64px):

| Order | Item (aria/title) | Target | Active on boards |
| --- | --- | --- | --- |
| 1 | Home | 03 Home | 03, 30 |
| 2 | Chat | 04 Main | 04, 05, 06, 07, 24 |
| 3 | Inbox (+ count badge, hidden when active) | 08 Inbox | 08 |
| 4 | Tasks | 09 Tasks | 09, 10, 11 |
| 5 | Agents | 12 Agents | 12 |
| 6 | Knowledge | 13 Knowledge | 13 |
| 7 | Workbench | 14 Workbench | 14, 15 |
| 8 | Apps | 16 AppStore | 16, 17, 18, 19, 20, 21 |
| 9 | Devices | 22 Devices | 22, 23 |
| — | spacer | | |
| 10 | Settings | 29 Settings | 25, 26, 27, 28, 29 |
| — | drum foot ornament | | |

Dock (17 boards: 03, 04, 05, 06, 07, 08, 09, 10, 12, 13, 16, 17, 18, 19, 20, 21, 24): KHO → 04 (active only on 04), LỊCH / ĐƠN / GHI → 16 (placeholders), separator, AgentBrain (community) → 16, AgentWiki (community) → 18, separator, "Add mini-app" → 16. No dock on 01, 02, 11, 14, 15, 22, 23, 25–32.

Settings side nav (25, 26, 27, 28, 29): Account & appearance → 29 · Members & roles → 26 · Agent approvals → 24 (room page, placeholder) · Usage & budget → 28 · Audit log → 27 · Partners → 25 · Connectors & MCP → 21 (21 highlights rail "Apps", not Settings).

Room side nav (04): rooms → 04 / 14 (dev room) / 24 (shared room); New room → 07; Direct → 05; Agents → 12; setup card → 02. DM side nav (05): Direct → 05; New message → 07.

Command palette ⌘K (06): scopes All, Messages, Tasks, Files, People & agents, Mini-apps, Commands; results open 10 / 04 / 16; `⌘↵` opens in side panel; `esc` closes. Compact bottom bar (31): Home, Chat, Inbox, Mini-apps, Search.

Reachability (content + shell links): **orphans** with no inbound link from any other board: 19 Widgets, 31 Compact, 32 Tokens (expected for 31/32 as references; 19 needs an entry point, e.g. from 20 or 16). Reachable only through shell navigation: 09 Tasks, 13 Knowledge, 22 Devices. 30 States is reachable only from Home's "blocked" item (placeholder).

Navigation label vs page title mismatches (AGENTS.md: navigation label equals page title): rail "Chat" vs room title; rail "Apps" vs page "Mini-apps" and compact "Mini-apps"; Settings "Agent approvals" opens a shared room; "Connectors & MCP" lives under Settings but highlights rail Apps; task step wording "Waiting on {person}" vs Inbox tab "Waiting on others".

Placeholder links to replace with canonical destinations: Inbox "Review" approval → room (should open trusted approval detail); dock LỊCH/ĐƠN/GHI/AgentBrain → store; Home "blocked" → States; Agents partner bot → shared room; Search command result → task page.

### 4.2 i18n string domains (en / vi)

Only English strings were read. Vietnamese board titles below come from `canvas.json`; vi body strings are not verified. Fixture content in the en boards is often Vietnamese business data; that is DEMO data, not UI copy, and must not enter the en catalog.

| Board | en title | vi title (canvas) | String domains (proposed namespaces) | Formatting / i18n notes |
| --- | --- | --- | --- | --- |
| 01 `Login` | Sign in | Đăng nhập | auth.server, auth.sso, auth.accounts, auth.help, errors.network | countdown m:ss; certificate fingerprint mono; "step n of m" |
| 02 `Onboarding` | Onboarding + Setup Concierge | Bắt đầu + Setup Concierge | onboarding.steps, workspace.create, workspace.join, setup.cards, setup.chat | region names; "n / m ready"; role-specific copy |
| 03 `Home` | Home · today | Trang chủ · hôm nay | home.greeting, home.cards, inbox.types, agents.status | long date; time-of-day greeting; spelled-out count ("Four things") needs ICU plural/number |
| 04 `Main` | Room · widgets, pins, mini-app panel | Phòng · widget, ghim, panel mini-app | shell, rooms.list, room.header, message, composer, task.widget, approval, widget.common, pins, miniapp.panel, dock | day divider date; currency VND `142.500.000 ₫`; "n people · m agents"; sending states |
| 05 `Thread` | DM + thread | Tin nhắn riêng + thread | dm, thread, presence, receipts, composer | "n replies"; relative/clock times; typing |
| 06 `Search` | Search & commands ⌘K | Tìm kiếm & lệnh ⌘K | search.scopes, search.groups, commands, a11y.keyboard | highlight must respect diacritics/IME; platform key glyphs |
| 07 `NewRoom` | New room | Phòng mới | room.create, room.visibility, agents.mode, miniapp.room, channels.bridge | "n agent turns a day" plural |
| 08 `Inbox` | Action Inbox | Hộp việc | inbox.tabs, inbox.cards, approval, question, result, notifications.prefs, quiet_hours | expiry times; "Undo · n min"; tab counts |
| 09 `Tasks` | Tasks board | Bảng công việc | tasks.board, tasks.status, tasks.filters | durations "2 h 10 m"; "n this week" |
| 10 `McpTask` | Task · MCP Form, App, durable Task | Việc · biểu mẫu MCP, App, Task bền | run.timeline, mcp.form, mcp.app, mcp.task, authority | form field labels may come from server schema (server-localised); dates dd/mm/yyyy; percent |
| 11 `DiffReview` | Review & accept | Nghiệm thu | review.diff, review.evidence, review.decision | +/− counts; test counts/time |
| 12 `Agents` | Agent profile | Hồ sơ agent | agents.profile, agents.stats, agents.permissions, agents.rooms | currency; percent; "version n" |
| 13 `Knowledge` | Knowledge | Tri thức | knowledge.sources, knowledge.acl | relative updated time; item counts |
| 14 `Workbench` | Workbench TUI | Workbench TUI | workbench.header, workbench.sessions, terminal.status | terminal content not localised; "cols×rows" |
| 15 `WorkbenchChat` | Workbench chat | Workbench chat | workbench.chat, runtime.events, command.approval, artifacts | resources (vCPU, GB, %) |
| 16 `AppStore` | Mini-app store | Kho mini-app | apps.store, apps.categories, trust.badges | install counts "4.1k" compact number |
| 17 `AppDetail` | Official mini-app detail | Chi tiết mini-app official | apps.detail, apps.contributes, apps.access, apps.versions | semver; currency |
| 18 `AppInstall` | Community install review | Xem xét cài app cộng đồng | apps.install, permissions.review, retention | "deleted after n days" |
| 19 `Widgets` | Message widget catalog | Danh mục widget tin nhắn | widgets.types, widgets.snapshot | weekday short names (T2…CN in vi); file sizes |
| 20 `AppSDK` | Build a mini-app | Làm mini-app | sdk.manifest, sdk.surfaces, sdk.publish | manifest keys are not translated |
| 21 `Plugins` | Connectors & MCP | Kết nối & MCP | connectors, mcp.conformance, packages.import | protocol names untranslated |
| 22 `Devices` | Computer Use · devices & consent | Computer Use · thiết bị & xin quyền | cu.statusbar, cu.modes, devices, consent | countdown "mm:ss left"; OS names; shortcut glyphs per platform |
| 23 `ControlModes` | Mode B delegated · C isolated | Chế độ B giao quyền · C cách ly | cu.delegated, cu.isolated | durations; currency |
| 24 `Shared` | Shared room + approvals | Phòng chung + phê duyệt | federation.room, federation.permissions, approvals.policy | org short tags |
| 25 `PartnerInvite` | Invite partner | Mời đối tác | federation.invite, stepper | retention years |
| 26 `Members` | Members & roles | Thành viên & vai trò | members, roles, invites | "invited n days ago"; dates |
| 27 `Audit` | Audit log | Nhật ký kiểm toán | audit.filters, audit.results | timestamps hh:mm:ss; "Yesterday" |
| 28 `Usage` | Usage & budget | Sử dụng & ngân sách | usage.stats, budgets | month names; currency |
| 29 `Settings` | Settings | Cài đặt | settings.appearance, settings.privacy, settings.sessions, settings.update, auth.signout | language names shown in their own language; MB sizes |
| 30 `States` | System states | Trạng thái hệ thống | states.offline, states.access, states.session, states.agent, states.extension, states.empty, toast | countdown seconds; "Undo · ns" |
| 31 `Compact` | Narrow window 390 | Cửa sổ hẹp 390 | shell.compact (reuses inbox/room domains) | longer vi strings at 390px |
| 32 `Tokens` | Brand & tokens | Thương hiệu & token | design-system docs only (not shipped UI) | — |

Cross-cutting domains: `common` (buttons Cancel/Close/Back/Retry/Undo/Open), `shell`, `a11y` (all aria-labels such as "Approval request", "Pinned", "Close mini-app", "Open in window"), `status` (chip vocabulary: running, done, waiting, blocked, approval, question, review, accepted, denied, pending, removed, allowed, asks first, never, not run, pass, connected, reconnect, offline, limited), `trust` (OFFICIAL · DEWEE, COMMUNITY, MCP APP, MCP FORM, SHARED, PARTNER, AGENT, DEMO DATA), `format` (VND with `.` grouping, dd/mm dates, 24h time, relative time, durations, file sizes, compact numbers, plurals). Canvas row notes for vi are available for page grouping (see §0).

---

## 5. Gaps, conflicts and decisions for the PM checklist

### 5.1 Design defects to fix in the design source

1. Board 09: `class="chip undefined"` on a Running card.
2. `.statusbar` has no stylesheet rule (inline colors only) and a dark override with `!important`; tokenise.
3. `.h3` and `.drum` defined but unused; hard-coded colors listed in §1.2.
4. Boards 14/15 force dark theme inside the light set; confirm intent.
5. Rail Inbox badge count is inside an element whose `aria-label="Inbox"` overrides content, so the count is not announced.
6. Terminal output uses `role="img"` (board 14) and isolated desktop view too (board 23); terminal needs an accessible text alternative and focus model.
7. Copy defect "Not an Dewee approval" (board 10) → "Not a Dewee approval".
8. Spelled-out numbers inside headings ("Four things", board 03/08) need ICU number/plural handling.
9. Shortcuts drawn only with macOS glyphs (⌘K, ⌘↵, ⌘⇧., ⌃C).
10. Navigation mismatches and placeholder links listed in §4.1.

### 5.2 Conflicts with PRD / AGENTS.md (decided by the owner, D23)

The owner kept every element below on 2026-12-02. The last column states the decision and the invariant the implementation must hold. Where no form can hold the invariant, the row says so and waits for the owner.

| Design element | Conflict | Source | Decision (D23) and invariant |
| --- | --- | --- | --- |
| Community mini-app store with install counts, "Submit to community", official review pipeline (16, 20) | PRD non-goal "Do not rebuild … marketplace backend"; R29 "no mandatory public marketplace"; integration doc "no second marketplace", registry maturity unverified | PRD scope, R29, DEWEE-INTEGRATION | **Keep.** The catalog, counts, ratings and review pipeline are a signed, reviewed catalog served by Dewee; the client consumes it and hosts no second marketplace. |
| "Isolated app" renderer: publisher HTML/JS in a sandbox with a Dewee SDK (18, 20) | R32 "arbitrary custom UI outside MCP Apps" is Later; AGENTS.md "No unapproved arbitrary code" | PRD R32, AGENTS.md | **Keep.** Only signed, reviewed packages, rendered in the isolated content origin of the MCP Apps host (no third isolation lane). Hot reload is development-only behind a flag. |
| Official business mini-apps (stock, orders, calendar, notes, kanban) with refunds (04, 16, 17) | PRD non-goals (no CRM/Notion-like rebuild); refund approval is a money-moving action | PRD scope, AGENTS.md | **Keep** as official extension packages that read only connected, authorized sources: Google Calendar for the calendar app, and Google Sheets for stock and orders (owner, 2026-12-02: "Google Calendar + Sheets"). Notes use Dewee knowledge documents and the board uses workspace tasks (coordinator decision, 2026-12-02). Writes go through a typed approval. Refund is a typed Dewee approval bound to the action and rechecked at the side effect. |
| Two-way external channel bridge for a room (07) | not in PRD/R-list | PRD | **Keep.** Linking a channel conversation to a room needs explicit authorization. External participants stay unverified data, never workspace members. |
| "Trust this certificate for this server only" (01) | local TLS exception lowers a security boundary | AGENTS.md security | **Keep** on desktop. Trust is per server, pinned to the server's CA certificate or SPKI (never the leaf certificate), explicitly confirmed in trusted native UI, revocable and never global. MDM or admin-provisioned trust is preferred. On web the browser owns trust, so the UI explains that. |
| "Pay for accepted work, not tokens" headline (28) | pricing claim not in PRD | PRD | **Keep the page, neutral headline** (owner, 2026-12-02: "Dùng câu trung tính (Recommended)"). The line matches current pricing: one license per workspace, with model costs paid through the customer's own provider. It changes when the pricing changes. |
| Undo accept (2 min) and Undo send (5 s) (08, 30) | needs server-side reversible decision semantics; one logical decision rule | R07, R16 | **Keep** with a server-owned window. Undo send is an authorized retract inside that window; the client never delays the send. |
| Agent approval policy radios in a room panel, linked as workspace "Agent approvals" (24, 29 nav) | scope ambiguous (room vs workspace); admin ceiling must be server policy | R16, AGENTS.md authority | **Keep** as a workspace policy page with an admin ceiling; a room may only narrow it (recorded as an assumption in the plan). |
| Approval "Edit draft" (04) | an approval is bound to its action hash | R16 | **Keep.** An edited action is a new action with a new hash, and it needs a new approval. The old case is superseded. |
| Acceptance metrics, agent outcome stats, spend by DevBox and community mini-app (03, 09, 12, 28) | no upstream source today | PRD metrics | **Keep.** Each value comes from a real upstream source. Until that source exists the card shows as unavailable, never as an estimate. |
| Fonts loaded from a CDN (all) | desktop requires signed local assets; PWA offline shell and privacy | R02, AGENTS.md | Not a D23 decision; existing rule: bundle or self-host fonts. |
| Update card "Signed by … · pilot channel" (29) | release/signing claim | AGENTS.md release rule | Not a D23 decision; existing rule: render from real update metadata only. |
| Audit note "same records in CLI and admin console" (27) | parity claim must be evidenced | AGENTS.md parity | Not a D23 decision; existing rule: show only after trace parity is verified (#130). |
| Consent dialog drawn as in-app card (22, 23) | must be trusted native UI, non-replaceable; unavailable on web/PWA | AGENTS.md, R26 | Not a D23 decision; existing rule: a desktop native window; web explains that it is unavailable. |

### 5.3 Features with no MVP gate or follow-up issue (UNASS)

- Mini-app platform: dock (S10), panel host/sheet (C24, Z13), pins (C07, C16, C26, X25), built-in widget catalog and actions (C15, C35, X22, X23), extension commands (C22), room app bindings (C44, X08), catalog/store/detail/settings/refund (A16, A24, C17, X01–X05, X07, X09–X11, X13), SDK and publishing (X27–X30). Nearest: R03, R13, R29 (#14), R44, R47.
- Search (C36, C37): R11 is P1 but not in G0–G7 acceptance.
- Knowledge (K10–K15): R18 P2.
- Metrics, usage and budgets (A21, W18, K06, M11–M15, W30): PRD success metrics and workspace-administrator persona (budgets); R27 covers only DevBox compute governance.
- Agent management (K03, K08): R14.
- Admin roles and audit (M04, M07–M10): R05, R31.
- Approval policy (U20): R16.
- Calendar data on Home (A22), managed server preset (A07), density (M18), crash reports (M23), channel bridge (C45, not in PRD).

Decision (D23, 2026-12-02): all of these are kept. None is marked out of scope. Each gets an owning issue, listed in §5.6. Until its contract exists, a feature renders its gated or dark state, so pilot users never see an unbacked feature as working.

### 5.4 Required states and screens not drawn

- Global: loading skeletons (no board shows one), stale/conflict, unsupported server version, rate-limited, degraded with last-update time, 768/1024/1440 adaptive variants (only 390 drawn), web/PWA install prompt, Web Push opt-in, service-worker update/rollback, keyboard shortcut help, Ctrl-key variants.
- Missing screens: workspace switcher menu; account menu; trusted approval detail (UX.md wireframe B); join-with-invite; room settings/members/leave; Files view; message edit/delete/reactions; new task dialog; new agent; agent permission change review; knowledge document detail, Add document, Drive connect; DevBox selector/list/wake/sleep/terminate and maximize/pop-out (R19, R20); extension disable/uninstall and update permission diff (R13); Add MCP server + auth; plugin import compatibility report (R46); MCP task card in Inbox (UX.md); device enrollment, grant revoke, emergency-stop result (R24–R26); partner request pending/declined; member invite dialog and remove confirmation with last-owner protection; settings for server/account/notifications/diagnostics (UX.md Settings row).
- Gate walk (plans/MVP.md acceptance vs boards):
  - G0: registry disposal (extension disable cancels subscriptions/actions) has no UI; fixture mode is shown only as the `DEMO DATA` chip.
  - G1: no board draws the core journey itself: asking the Super Agent with a streamed answer, reopening history, interrupted-stream recovery, revoke/sign-out result (C27). Session ended (30) is the only auth recovery state.
  - G2: join-with-invite, entitlement/provisioning failure, cancel, member (non-owner) role view, "first useful answer" moment and resume-after-restart banner are not drawn.
  - G3: drawn adequately (rooms, DM, offline, failed send, removed member); reconnect replay has no visible state beyond the offline banner.
  - G4: deny outcome, expired/stale approval rejected by server, and "private outcome to requester, public status in room" split are not drawn.
  - G5a: MCP App panel/fullscreen mode, declined form result, wrong-requester view, revoked app, text fallback are not drawn.
  - G5b: compatibility report for Claude/OpenAI samples, uninstall, durable MCP Task cancel and final result are not drawn.
  - G6: reconnect after detach, revoke, resize, high-output truncation and sleeping/wake states are not drawn.
  - G7: install/upgrade/rollback beyond the update card, pilot feedback entry point, attachment-disabled explanation beyond the disabled chip are not drawn.
- Per-screen "Not drawn" lists in §2 are the authoritative state checklist.

### 5.5 Open questions

1. Is the light-set Workbench intentionally dark-only?
2. Which mini-app types (catalog widgets, isolated apps, MCP Apps) are in MVP scope, given §5.2? **Answered (D23):** all three are in scope. Isolated apps run under the invariant in §5.2.
3. Is "Agent approvals" a workspace page, a room setting, or both (with ceiling inheritance)? **Answered (D23):** a workspace policy page with an admin ceiling; a room may only narrow it.
4. Should Home ship in G4 with only server-backed cards, hiding DEMO metrics and calendar? **Answered (D23):** every card is kept. Each renders only from a real source and otherwise shows its unavailable state.
5. Who owns search (R11) and knowledge (R18) gating before G7? **Answered (D23):** search is #138 (an upstream request); knowledge is #128.
6. Verify vi strings and dark rendering from the 96 variant boards before i18n catalog work.

### 5.6 Owners of kept features (D23)

Client issues are in this repository. Upstream owners are in nextlevelbuilder/dewee (`dewee#`). Class: (a) client-only; (b) the upstream operation exists and needs only relay exposure; (c) new upstream semantics; (d) the feature touches an AGENTS.md invariant, which its issue states.

| Rows | Class | Client issue | Upstream owner |
| --- | --- | --- | --- |
| Capability ids for every kept feature | a | #111 | none |
| Capability map from the server's read | a | #135 | an upstream request |
| A03 per-server certificate trust | a, c, d | #112 | an upstream request (capability and kill switch) |
| A07 managed server preset | a, d | #139 | none |
| X28 isolated publisher apps; C17 community app card in a message | c, d | #113 | upstream requests (review pipeline, slice of an upstream request), then an upstream request |
| X29 hot reload | a, d | #114 | none |
| Mini-app panels on macOS / Linux | a, d | #115 / #116 | none (Windows is #85) |
| X01–X05, X07, A16, A24, X30 community catalog, card actions, app header and publishing | c, d | #117 | an upstream request (catalog), an upstream request (review), both slices of upstream requests |
| C25, A22, X10 official stock, orders, calendar, notes and board apps | c | #118 | an upstream request (Google Calendar and Sheets), upstream requests |
| X11 refund from a widget | b, c, d | #119 | an upstream request (decide), an upstream request (refund continuation adapter) |
| C07, C15, C16, C26, C35, X22, X23, X25 pins and widgets | c | #120 | an upstream request |
| S10, C24, Z13, C44, X08, X27, X09, X13 dock, panel, room bindings, SDK, app settings, data and access | a, c | #121 | upstream requests |
| C38 agent commands, C22 extension commands | b, c | #122 | upstream requests |
| C45 channel bridge | c, d | #123 | an upstream request (an upstream request is closed) |
| Z09 undo send | c, d | #124 | an upstream request |
| W08 undo acceptance | c, d | #137 | an upstream request |
| C14 edit approval draft | c, d | #125 | an upstream request |
| W20 pause, Z08 templates | c | #126 | upstream requests (relay after an upstream request) |
| A21, W18, K06, M12, M13 metrics and spend; W30 run budget; board 28 neutral headline | c, d | #127 | an upstream request (server-computed), an upstream request (run budget), upstream requests |
| K10, K11, K15 sources, filters, reader-only answers; K13 add document, K14 connect Drive | b, c, d | #128 | upstream requests (K15 search), an upstream request (text), an upstream request (upload), an upstream request (Drive) |
| K03 new agent, K08 change permissions | b | #129 | an upstream request |
| M07, M08 audit table and filters, M09 export, M10 parity note | b, c | #130 | upstream requests (activity MCP parity) |
| U20 agent approval policy | c, d | #131 | an upstream request (related an upstream request) |
| C36, C37 search | c, d | #138 | an upstream request |
| M18 density | a | #140 | none |
| M23 crash reports | c, d | #141 | an upstream request (Gateway intake; local export fallback) |
| M04 change role | b, d | #147 | upstream requests |
| M11 period, M14 edit caps, M15 agents pause at the cap | b, d | #148 | upstream requests |
| CLI/MCP parity for the relay domains | b | none | upstream requests (tracker an upstream request) |
