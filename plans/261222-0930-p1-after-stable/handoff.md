# Handoff: P1 after stable v0.1.0 (2026-12-22)

Desktop stable **v0.1.0 is published** and the `dev` freeze is lifted. Do not repeat any release step: the release tracker [#411](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/411) is closed with the evidence. This page says what is open now, why, and what proves each item done. GitHub issues hold the live state; re-check them before starting.

## Release: done

- `v0.1.0` was published on 2026-12-22 from the same `main` commit as `v0.1.0-rc.6`, which the owner had checked. The signed macOS and Windows installers, the Linux preview, the stable updater manifest and the production web deploy are recorded on #411. The G1 acceptance is in [EVIDENCE.md](../EVIDENCE.md).
- `main` was merged back into `dev` (#443). New work branches from `dev` and targets `dev`.
- The next signed release or production deploy needs new owner approval ([release channels](../../docs/RELEASE-CHANNELS.md)). The v0.1.0 approval does not carry over.
- Known limits: no person has installed the Windows build on a physical machine, and Linux was not tested on a device (#315). Until nextlevelbuilder/dewee#3365 ships, a person has no signed-in apps list or remote sign-out for a lost device.

## Closed since the 2026-12-19 handoff

| Issue | State of the evidence |
| --- | --- |
| #73, #186, #188 | Verified by the owner on a physical Apple Silicon Mac: sign-in and the G1 journey, including reattach after a reload |
| #160 | Verified by the owner: the first Cmd+Q quits at once on the signed production identity |
| #429, #430 | Verified by the owner: new conversation button, Computer Use banner |
| #431 | Accepted by the owner. Steps open to their kind, tool, outcome and times (#434). Tool inputs and results and thinking are not served (nextlevelbuilder/dewee#4772), and replies read only from history offer no steps (nextlevelbuilder/dewee#4283) |
| #158 | **Closed by the promotion merge, not by a check.** CI escape tests passed on Windows WebView2. A mini-app view in the installed Windows beta is NOT TESTED, and the issue's last comment lists the unproven channels. Third-party views stay off until those are closed |
| #404 | **Closed by the promotion merge, not by a check.** Unit tests pass. The date on a multi-day approval expiry is NOT TESTED on staging |

## P1, in priority order

The user-visible changes merged on 2026-12-22 after the release (#424, #425, #446–#455, #457–#460, #462) have not been checked signed in on staging, on a real device or in an installed PWA. The only signed-in staging checks since then are the two search checks of 2026-12-23 (item 4), which cover recent searches (#450). Each item below says which evidence is still missing.

1. **#336, agent action Inbox and run visibility.**
   - Merged: accurate empty steps copy (#424), and listing, opening and resolving agent interaction cases (#425).
   - Open: staging evidence for #425 (list, open, resolve, a stale resolve, and the denied and off states). The trace of a reply's run waits on nextlevelbuilder/dewee#4932, which gives the client its id. Then the split between the action Inbox and mentions and reactions. Check the served contract before each slice.
   - Whisper cards, Catch Me Up and scheduled send have no client route.
   - Questions with set options can only be answered in the conversation: the client case detail does not carry the options (nextlevelbuilder/dewee#4931).
   - Steps on history replies are blocked on nextlevelbuilder/dewee#4283. When history rows carry `run_id`, open steps by id and delete the matching by words; for an older server, offer no steps instead of guessing.
2. **#372, everyday mobile-first PWA.**
   - Merged: one-button sign-in (#376), live approvals, tasks and Inbox (#377), a live Home (#447), message formatting (#454, for #330) and correct handling of input-method keys (#455).
   - Open: checks at 390 and 768 px on a real mobile browser and as an installed PWA, with denied and offline states. Web Push is #256.
   - Pause all, voice input, rooms, members and onboarding have no client route. An offline read cache needs a product and security decision first.
3. **#98, unsent work at exit and OS shutdown.**
   - Merged, so do not build them again: the quit, logout and shutdown guards on the three systems, and (#446) the first message of a new conversation and the restart after granting Screen Recording. [SECURITY.md](../../docs/SECURITY.md) describes each one and what is not covered.
   - Done when: a real macOS logout or shutdown, a real Windows sign-out and a real Linux logout (GNOME, and KDE Plasma 6 on Wayland) each ask when there is unsent work, and do not ask when there is none. On KDE with X11 or Plasma 5 no warning is expected; record what happens. This needs a person at each machine; the steps are in #446.
4. **#138, global search.**
   - The first client slice (#406) and recent searches (#450) are merged and on staging. **#138 stays open.**
   - Checked signed in on staging twice on 2026-12-23 with one account: [round 1](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/138#issuecomment-7977543766) on the web client, [round 2](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/138#issuecomment-7978765312) on web `0.2.0-beta.8` and Dewee Beta for macOS `0.1.0-beta.142`. Passed on the web: sign-in with the `search` permission, matching with and without diacritics, highlights, the empty state, English labels, separation between two workspaces of that account, a personal task and a team task found and opened, exact spelling ranked first (agent descriptions only), recent searches, keyboard-only use except Cmd+Enter, and clearing on sign-out. Passed in the desktop app, and nothing else tried there: search without diacritics, highlights, and opening a team task with Enter.
   - NOT TESTED on staging: separation between members (needs a second existing account), Show more (no section had more than 5 results), the `forbidden`, `off`, `timeout`, `partial` and `error` section states, removal of a result after access is lost, Cmd/Ctrl+Enter, and everything in the second client slice.
   - Second client slice, in review and tested with fixtures only: results added with Show more are read again on every recheck (#468), a notice when listed results are gone, one automatic resend on reconnect for a search nobody answered, and a palette line that says why search is unavailable. The side panel (Ctrl/Cmd+Enter) opens mini-apps only: no existing panel can show a knowledge document, task, team task or agent outside a conversation, so those lead to their page.
   - Out of scope since 2026-12-23, when the owner delegated the scope: messages and files moved to #469 (nextlevelbuilder/dewee#4406 and nextlevelbuilder/dewee#4937), and the index-lag notice was dropped because the server reads live tables and sends no `indexed_at`.
   - Knowledge snippets: the owner agreed on 2026-12-23 to leave the document path out. The Gateway change (Refs nextlevelbuilder/dewee#3411) cuts the snippet from the summary only and still finds a document by its path. Staging shows the path until that change is deployed there.
   - Found in round 2 and [claimed by another session](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/138#issuecomment-7979570343) on `fix/search-staging-qa`: letters lost in the search box when keys arrive in a burst (seen with an automated tool), a reload that sometimes shows the signed-out page, an agent result that opens a "server does not support this" page, and advice to check the connection when the workspace is inactive (its capability read answers 503 `upstream_unavailable`). Found and not in that claim: a personal task just created in the waiting state shows as "Stopped" under "Done".
   - nextlevelbuilder/dewee#4429: decided on 2026-12-23 that search over the API, CLI and MCP stays on when the Gateway is promoted, while search in the Dewee clients stays off in production until staging shows that one member cannot find another member's private results. Nothing in production changed, and the promotion still needs owner approval. The issue stays open until the release notes and user docs describe search.
5. **#329, long conversations.**
   - Merged: conversations of more than 200 messages mount only the rows near the view (#448), find in the loaded messages (#452, for #334), Ctrl/Cmd+F for it in the desktop app (#457, for #334), and a resizable steps panel (#453). #448, #452 and #453 were checked in Chromium only; #457 only in unit tests, not in a real desktop window.
   - Open: checks in Safari, the desktop WebViews, on real phones and with screen readers, and Ctrl+F in WebView2 on Windows, which has its own find box; inspector tabs once there is a second kind of content; then the sidebar quick filter and multi-select copy.
6. **Verification and CI reliability.**
   - #158 and #404: run the missing checks above and add the result to each issue. Reopen it if the check fails.
   - #422: closed with evidence. The related case of two overlapping switch reads (#461) is fixed in #462.
   - #419: fixed in #445 by waiting until openbox really manages a window. Close it after 20 green Linux selftest runs in a row on `dev`.

## Blocked or waiting

| Item | Waiting for |
| --- | --- |
| #410, only terminal run-status values count as ended | nextlevelbuilder/dewee#4452, the outcome of the last run |
| #148, edit spend caps | An upstream caps write for clients. Upstream `dev` does not serve one |
| #432, a person's own attachments after a reload, and files in shared rooms | nextlevelbuilder/dewee#4774 for own attachments; a room-scoped file read upstream for rooms. PNG, JPEG, GIF and WebP images an agent sent in the person's own conversation show as thumbnails, also after a reload (#460) |
| #252, trusted approval detail and new-task dialog | Owner approval for a staging test workspace. The requester outcome slice (#403) is merged |
| #4, setup cards | Read only with a console link (#451). Answering one needs nextlevelbuilder/dewee#3362 |
| Asking for the `devices` and `workspace_controls` scopes without guessing | nextlevelbuilder/dewee#4930 |

## After P1

Five workstreams, each with its own owner and worktree: onboarding (#4), team rooms (#5, #328–#335), agent collaboration (#6, #252, #336), Computer Use (#12, #16–#19, #344) and DevBox (#9, #11). One integration owner agrees changes to shared protocol, capability, sign-in and native IPC code before anyone implements them.

First slices merged: a person lists and revokes their own devices and grants (#458, for #16); a team task in review can be approved or rejected, and a workspace owner or admin can cancel their own running task (#459, for #6). Neither slice is checked on staging, and both issues have more open than that: #16 still needs its browser and folder demos, a locked-desktop test and a signed provider, and #6 needs native rooms and nextlevelbuilder/dewee#3231. Team rooms and DevBox wait on Gateway contracts named in their issues.

## Working rules

[AGENTS.md](../../AGENTS.md) governs. For this work in particular:

- Several agents work here in parallel. Check for a claim comment, fetch before every push, and update a branch by merging `origin/dev` into it.
- Every PR needs an independent review and green `ci-ok` and `pr-title`. Squash-merge it pinned to the reviewed head.
- Close an issue only with evidence from the build or staging. A PR body or commit that says it closes an issue will close it when `dev` reaches `main`, checked or not, so write "Refs" until the check is done.

## Questions for the owner

1. May a staging test workspace be created for #252?
2. For #138: which second existing account can be used on staging, to check that one member cannot find another member's private results?
