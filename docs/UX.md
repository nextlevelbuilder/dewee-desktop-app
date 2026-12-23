# UX specification and screen wireframes

See [proposed UX/AX standards](UX-AX-STANDARDS.md) for complexity absorption, multiplayer behavior, performance budgets, permission affordances and evaluation criteria. These are design-review proposals; existing MVP sequencing and authorization gates remain unchanged.

Design for daily collaboration, not an admin dashboard. Default shell: workspace rail, navigation/rooms, central conversation, optional resizable right sidebar. Users can collapse navigation, resize panels, maximize/pop out Workbench, return via deep link. Keyboard navigation, focus restoration, accessible names, reduced motion, font zoom, English/Vietnamese, system/light/dark. Preserve drafts and sidebar state per workspace; never display previous-tenant content during switching. Native security consent and emergency controls outside plugin UI. Treat visual examples as mock data.

## Screen inventory

| Screen | Key content | Empty/error/recovery states |
| --- | --- | --- |
| Connect & onboarding | Welcome, Dewee SSO signup/sign-in, invite or create/choose workspace, native Setup Concierge and first useful task; self-host secondary | Invalid TLS/origin, expired login, entitlement/provisioning failure, missing provider, unsupported version, role-aware resume |
| Inbox | Mentions, tasks, questions, approvals, grouped status | Nothing needs attention, pending/expired/refused, retry |
| Room | Message timeline, threads, composer, agents, task links | No messages, offline/draft, failed send, removed membership |
| DM | Human or agent participant, private history | Invite unavailable, blocked resource |
| Task board | Authorized linked task, assignee, status, outcome | No task, stale conflict, missing permission |
| Knowledge | Links/authorized search and previews | Resource access denied, removed, index lag |
| Run explorer | Live semantic events, final result, trace link, cancel | Waiting approval, provider error, unknown/recover |
| Devices | Enroll, grants, activity, pause/stop/revoke | Offline, unsupported OS, expiry, permission denied |
| Settings | Server, accounts, notifications, privacy, updates, diagnostics | Secure store unavailable, update rejected |
| Extensions | Catalog, permissions, profile, install/enable/disable/rollback | Incompatible, missing dependency, failure, revoked |
| DevBox Workbench | Box/session selector, TUI/Chat/changes/files, lifecycle | Sleeping, no backend, wake progress, no access, reconnect, unsupported mode |

## First-run and future partner UX

See [onboarding](ONBOARDING.md) for the exact novice, returning and invited paths. No technical terms, manual gateway key, separate Dewee dashboard wizard or unnecessary provider question. Secure browser handoffs return to same native screen; show canonical setup progress, one next action, recovery without repeated data. For future [shared contexts](FEDERATION.md), show verified external badge, owner, participating organizations, share scope and policy preview; invite/DM consent, resource ACL and revoke states. Never expose unimplemented capabilities.

## Native interactive capability surfaces

Render MCP Apps inline or in right panel/fullscreen when negotiated, native forms with safe accept/decline/cancel, and durable MCP task cards in inbox/activity. Preserve text fallback and distinguish live state vs historical snapshot. Plugin manager imports portable/vendor packages with component-level compatibility, permission changes, unsupported features and fresh connection flow. Map sidebar apps, settings, mentions and file viewers to existing navigation/composer/preview slots; no second UI system. See [MCP](MCP.md), [plugin compatibility](PLUGIN-COMPATIBILITY.md), [Clarkcant research](CLARKCANT-RESEARCH.md).

## Wireframe A: team room + execution panel

```text
+--------------------------------------------------------------------------+
| Dewee    workspace v     Search / command palette        Inbox   Workbench |
+-----------+--------------------------------------+-----------------------+
| Rooms     | # engineering                        | DevBox Workbench  [^]x|
| # product | Minh: Fix reconnect in the gateway.  | api-dev v | Ready     |
| # eng     | Engineering Agent: Task assigned.    | session-12 v   + tab  |
| DMs       | [Task: fix reconnect] [Open session]  | [Chat][TUI][Changes]  |
| Agents    |                                      | Claude / Codex / DSH  |
| Tasks     | Thread: QA review                    | tool: tests running   |
| Knowledge | [Share diff] [Review requested]      |                       |
| Extensions|                                      | [Prompt / terminal]   |
|           | [Message or assign task...] [Send]   | [Detach] [Cancel]     |
+-----------+--------------------------------------+-----------------------+
```

For TUI use resizable terminal with keyboard focus and status line; mode availability from runtime capabilities. Explicitly distinguish detach, cancel current run, terminate session, and sleep box. Show input controller and observer status. Do not reveal other users' secret-bearing transcripts. Right sidebar can pin session even when main room changes; task linking deep link binds server/workspace/box/session and reauthorizes.

## Wireframe B: actionable inbox

```text
Inbox             [All] [Approvals] [Questions] [Tasks]
  Approval required   Deploy release to staging
  Requested by Engineering Agent · scope: staging · expires 10:30
  [View exact changes] [Approve] [Decline]
  Task blocked         Needs access to repository
  [Open workbench] [Request access]
  Completed            Review report ready
  [Inspect result] [Accept]
```

Approval button opens trusted detail with exact action, actor and scope. Stale approval rejected server-side. Avoid approvals by opaque generic text. OS notification previews private content off by default.

## Wireframe C: device and extension governance

```text
Device: My laptop       Connected | Active grant: none
  Agent: Research Agent  Resource: selected application
  [ ] Observe     [ ] Control   Duration: 15 min
  [Review native consent]   [Emergency stop]
Extensions   Profile: Engineering
  Workbench  Official   Active      [Permissions] [Disable]
  CRM panel  Declarative Available  [Review & install]
  Unknown provider: Incompatible    [Details]
```

Do not show grant successful until broker and Gateway acknowledge. Revocation confirmation shows actual state; local stop works even offline. Extension permission review shows changes from previous version, dependencies and publisher. Profiles do not increase rights.

## Shared presentation contracts

- **AI-presence colour.** `--accent-ai` (indicator: rings, borders, dots), `--accent-ai-ink` (text) and `--accent-ai-soft` (tint) in `packages/ui/src/tokens.css` mark only an AI being present or acting, such as the agent avatar (a squircle ringed in `--accent-ai`, partner agents included). Generic buttons, links, focus and selection stay on `--accent`. Both themes are held to 4.5:1 for the ink and 3:1 for the indicator on paper, paper-2, surface and the soft tint by `packages/ui/src/contrast.test.ts`, which also holds the ring to 3:1 on the green and orange fills an agent avatar with a hue keeps.
- **Avatar initials.** `avatarInitials` (`packages/ui/src/initials.ts`) takes the first user-perceived character of the first and last words ("Nguyễn Minh" gives "NM", "Đặng" gives "Đ"), after dropping bracketed asides ("Setup Concierge (beta)" gives "SC"). Pass the UI locale, as `Avatar` does. It normalises to NFC and never splits a combining mark or a joined emoji. Where `Intl.Segmenter` is missing, it falls back to a pattern that keeps combining marks, emoji modifiers and zero-width-joined emoji together.
- **Keyboard shortcuts.** Window-level shortcuts are registered once in `packages/app-core/src/shell/shortcut-registry.ts`. The registry refuses any shortcut that one key press would fire together with another, with the emergency stop (`Mod+Shift+.`, owned by `shell/device-control.tsx`), or with a key listed in `RESERVED_SHORTCUTS` (browser, WebView, text-editing, macOS and desktop-menu keys). That list holds every key in Chrome's and Safari's published shortcut lists that a page receives (shifted keys such as `Alt+Shift+I` listed on their own), the desktop menu keys, and the keys text fields use; other browsers, extensions, assistive technology and other OS keys can still collide. Chrome's `Ctrl+K` is deliberately left to the command palette, and `Mod+Shift+L` to the composer's link command although Safari is reported to use it for its sidebar (not in Apple's list). It judges conflicts as `matchesShortcut` matches events, on macOS and elsewhere, and on each host: a binding may declare `hosts: ["desktop"]` or `["web"]`, and then only conflicts, and only fires, on that host. Browser-chrome keys (tabs, history, bookmarks, address bar, menus, `F6`/`F10` focus cycling, the `Alt+Shift+I` feedback form) are free for desktop-only bindings; so is `Mod+F`, which opens find in a conversation in the desktop app; reload, the other find keys (`F3`, `Mod+G`), print, zoom, developer tools and `Alt+Left/Right` stay reserved on the desktop, whose WebView may act on them. Text-field keys (caret movement with `Alt+arrows` and `Mod+arrows` on macOS, `Ctrl+arrows` and `Ctrl+Home/End` elsewhere, and `Alt`/`Alt+Shift` with a letter or digit, which types a character on macOS) are reserved on both hosts inside text fields only, so a binding may use them if it declares `skipWhileTyping`. Planned keys that collide, such as `Alt+Shift+I` and `F6` (Chrome) or `Mod+\` and `Mod+Shift+\` (Safari's tab overview), need a desktop-only binding, a typing guard or a different key. Because Shift is ignored unless named, `Mod+K` also fires on `Mod+Shift+K`, so that key needs `Mod+K` tightened before it can be bound. Edge (duplicate tab) and Firefox (web console) use it as well, so the conversation list's filter is on `Mod+Shift+2`. A binding with `exactShift` stands aside while Shift is held, so `Mod+B` leaves `Mod+Shift+B` to the browser. Keys scoped to one widget (Enter, Esc, arrows) stay with that widget; the composer's format keys (`COMPOSER_SHORTCUTS`) act only in its text field but are checked with the global ones.
- **Message formatting.** The composer writes plain Markdown, and only what the message renderer shows: `composer-format.ts` checks new inline marks, and that a line format leaves inline code as it was, with the renderer's own parser, and refuses, with a reason, what would show as stray marks, break a block or make other lines part of one. Taking a code block off keeps words typed on its opening fence line; only a language name above code goes with the fence. In a table each cell is formatted by itself; rules and a table's delimiter row are left alone. Bold `Mod+B`, italic `Mod+I`, strikethrough `Mod+Shift+X`, code `Mod+Shift+E`, link `Mod+Shift+L`, numbered list `Mod+Shift+7`, bulleted list `Mod+Shift+8` and quote `Mod+Shift+9` toggle on the selection, or on the word or line at the caret; code blocks are on the toolbar only. The toolbar is closed until asked for, one scrolling row at any width, with 44 px targets on touch. Each command is one step of the browser's own undo, and none runs while an input method is still building a word: a toolbar press waits for the word to end.
- **Search.** `/search` and the Cmd/Ctrl+K palette share one entry: the palette offers "Search the workspace for …" from 2 characters while search is open to the person. When the server offers search but the person's sign-in or role does not cover it, the palette says which, with Sign in again when that helps; it says nothing about search on a server without it. Chips are All, Messages, Tasks (your tasks and team tasks), Knowledge, Files, People (agents), Mini-apps and Commands; Messages and Files say they are not searchable yet instead of showing no matches, and point to the conversation instead. Results come in sections with a count, the server's highlights and a state label for each section, and only what the person may open is listed. Results on screen are checked again every minute and when the page becomes visible: the list keeps its length, including what Show more added, and changes only once the whole check has answered. When results went away, their section says so politely ("Some results are no longer in this list: they changed, were removed, or you no longer have access."). The server does not say why, so no single reason is claimed, and nothing is said while a result may only have moved behind Show more. A result the server refuses when it is opened is explained by the page it opens. Cmd/Ctrl+Enter opens a mini-app in the side panel; every other result opens as its page, and the footer names the shortcut only on a row that has a panel. A search nobody answered is sent once more by itself when the browser comes back online; a refusal, a rate limit or a failing server waits for Try again. Keys that confirm an input method's composition (Vietnamese Telex, for example) neither search nor open a result, and commands match with or without accents. Enter never opens a result of the text before the last edit, and Escape clears the search, then leaves the page, from any control on it. While the box is empty the page offers up to 6 recent searches, reachable with the arrow keys and Tab, with a button that clears them: a search joins the list when the person opens one of its results or presses Enter in the search box, even before its results arrive, but not while typing or when Enter runs a command.
- **Long conversations.** The message log (`packages/app-core/src/features/conversation/use-message-window.ts`) holds the reading place by a message and its offset, so earlier messages, a streamed answer, late image or widget heights, a resize and a reconnect do not move it; a reader within 80px of the end is taken to it whenever it moves. Above 200 messages it mounts only the rows near the view and says each row's place with `aria-posinset`/`aria-setsize`. The focused row, a whole text selection (also one that ends in the running answer), messages that were not sent or not confirmed (their alert would be read out again) and rows whose controls the person used stay mounted wherever they are, so a row may keep state that starts with a click or input; state that starts on its own is lost when the row leaves the view and must live outside it. On the web, Ctrl/Cmd+F, Ctrl/Cmd+G and F3 mount the whole log for the browser's find in page; find opened from the browser's menu only sees mounted rows. `apps/web/dev/long-conversation/run.mjs` checks this in Chromium with 10,000 messages.
- **Filter the conversation list.** A field at the top of the Chat sidebar (`packages/app-core/src/features/conversation/sidebar-filter.tsx`), reached with `Mod+Shift+2` from anywhere in Chat, narrows the conversations, people and agents already loaded by name; it asks the server for nothing. Case, Vietnamese marks and punctuation between words are forgiven. The count is announced. When no conversation matches, the list says that only loaded ones were searched while there are more to load or the list could not be read, and Show more stays below. Esc, from the field or a result, clears it and returns focus to where the person was. The text is dropped when the account or workspace changes. The key does nothing under a dialog or where the sidebar is hidden.
- **Find in a conversation.** The search button in a room's or thread's header opens a bar above the log (`packages/app-core/src/features/conversation/find-in-conversation.tsx`). It searches the loaded messages' own text, file names and card words, not the page, so a match in a row that is not mounted counts and is mounted when the reader goes to it; case and Vietnamese marks are forgiven, as in Search. The bar always says that only loaded messages are searched, and points to earlier ones when there are any. It looks back from the reader's place: Enter or Up goes to the earlier match, Shift+Enter or Down to the later one, both wrap, and the count and match are announced. Moving never animates. Typing searches from the reader's place each time and brings them back to it when nothing is found or the field is cleared; a step to another match or a scroll makes a new place, and a longer or shorter query stays at the match stepped to while it still fits. Esc or Close leaves the reader where they are: at the match, or in their own place without one. In the desktop app Ctrl/Cmd+F opens it too, from anywhere in the conversation including the message field, and goes back to its field when it is open; the app leaves the key alone while a dialog is open or there are no messages, and closing find returns to where the key was pressed, or to the log after a match. In a browser or the PWA that key stays with the browser's own find.
- **Copy several messages.** Select in a room's or thread's header puts a checkbox before each loaded message and a bar between the log and the message field (`packages/app-core/src/features/conversation/select-messages.tsx`); the draft is untouched. Focus starts at the last message in view, Shift+click (or Shift+Space) ticks a range, and Esc or Done ends it and returns focus to the button. The selection is kept by message, not by row, so it survives rows that are not mounted, and it is dropped when the conversation, workspace or account changes and on sign-out. Copy writes plain text in conversation order, each message with its day, time and author (`transcript.ts`): what the screen shows, with files by name. It never holds a file token, a server file path or an id the app knows; a link signed by its query or fragment keeps only its address, though a secret that is part of a link's path cannot be told apart. A chart or metric card is copied by its words, without its numbers, and an approval, whose record is not in the message, as "[Card]". "Copied" shows only once the clipboard took the text; when it is refused, the bar says so, keeps the selection and shows the text to copy by hand.
- **Reduced motion.** The system setting and the app's own (`data-motion="reduce"`) stop every animation, transition and smooth scroll in `packages/ui/src/tokens.css`. An element whose resting look depends on its animation, such as the progress dots, also needs a still look.

## UI component and interaction tests

Story fixtures for 11 screens (loading, empty, populated, denied, offline, error, conflict). Virtualized timeline scroll anchor and unread jump; composer markdown/IME, attachments, keyboard shortcuts; responsive panels at desktop minimum and narrow widths. Accessibility tests, real WebView snapshots, no misleading mock data outside dev mode. Benchmark cold startup and long busy-room soak; memory bounds and process cleanup. User-test 3–5 design partners; prioritize completed tasks and discoverability, not admin feature count.
