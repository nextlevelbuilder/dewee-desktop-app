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

1. **#424 and #425.**
   - #424 makes the empty steps copy accurate. #425 lists, opens and resolves agent interaction cases in the Inbox.
   - Both are drafts being updated onto `dev`. #425 has one low QA finding to fix first, with a test: a detail read with an unexpected shape shows the "gone" copy instead of the unreadable state.
   - Done when: a fresh independent review approves, CI is green, both are merged, and staging evidence is on #336. For #425 that evidence covers list, open, resolve, a stale resolve, and the denied and off states.
2. **#336, agent action Inbox and run visibility.**
   - Whisper cards, the trace view in the Right Inspector, Catch Me Up and the Inbox split are still open. Check the served contract before each slice.
   - Steps on history replies are blocked on nextlevelbuilder/dewee#4283. On upstream `dev`, client history rows carry no `run_id`. When they do, open steps by id and delete the matching by words; for an older server, offer no steps instead of guessing.
3. **#372, everyday mobile-first PWA.**
   - One-button sign-in (#376) and live approvals, tasks and Inbox (#377) are merged. The other everyday screens, iOS voice input and the offline cache are open. Web Push is #256.
   - Done when, per slice: checked at 390 and 768 px on a real mobile browser and as an installed PWA, with denied and offline states.
4. **#98, unsent work at exit and OS shutdown.**
   - Merged, so do not build them again: the quit guard, the macOS Dock's Quit, macOS logout, restart and shutdown, Windows log-off and shutdown, and the Linux logout hold. [SECURITY.md](../../docs/SECURITY.md) describes each one; the macOS and Windows code is in `end_session.rs`.
   - Done when: a real macOS logout or shutdown, a real Windows sign-out and a real Linux logout each ask when there is unsent work, and do not ask when there is none.
5. **#138, global search.**
   - The first client slice (#406) is merged and on staging. The signed-in checks wait for a maintainer to sign in again with the `search` permission. The cross-member checks need a second existing test account.
   - nextlevelbuilder/dewee#4429 decides whether search stays on when the Gateway is promoted.
6. **#329, long conversations.**
   - The virtualized message list comes first, then the Right Inspector as its own PR.
   - Done when: a trace of a long conversation shows smooth scrolling, no jump on prepend or append, and focus and reduced motion still work.
7. **Verification and CI reliability.**
   - #158 and #404: run the missing checks above and add the result to each issue. Reopen it if the check fails.
   - #422: the cause is the test's fake server. It answers `Off` at enrolment while its switch read still says `On`, so the next poll starts a second broker and the test misses the short `Off` state. First make the fake consistent: turn its switch read off together with the enrolment `Off`, then assert that the view reaches `Off` and no second broker launches. Optional hardening after that: ignore a switch read sent before the enrolment answered `Off`, with a test for that order. Ignoring those reads alone does not fix the flake. Done after 200 passing local runs in a row.
   - #419: replace the fixed sleep with a bounded readiness check that proves openbox manages a window. An earlier wait on the window manager property failed and was reverted (#421). Done after 20 green Linux selftest runs in a row.

## Blocked or waiting

| Item | Waiting for |
| --- | --- |
| #410, only terminal run-status values count as ended | nextlevelbuilder/dewee#4452, the outcome of the last run |
| #148, edit spend caps | An upstream caps write for clients. Upstream `dev` does not serve one |
| #432, attachment preview after a reload | nextlevelbuilder/dewee#4774. Previews in the same session work |
| #252, trusted approval detail and new-task dialog | Owner approval for a staging test workspace. The requester outcome slice (#403) is merged |

## After P1

Five workstreams, each with its own owner and worktree: onboarding (#4), team rooms (#5, #328–#335), agent collaboration (#6, #252, #336), Computer Use (#12, #16–#19, #344) and DevBox (#9, #11). One integration owner agrees changes to shared protocol, capability, sign-in and native IPC code before anyone implements them.

## Working rules

[AGENTS.md](../../AGENTS.md) governs. For this work in particular:

- Several agents work here in parallel. Check for a claim comment, fetch before every push, and update a branch by merging `origin/dev` into it.
- Every PR needs an independent review and green `ci-ok` and `pr-title`. Squash-merge it pinned to the reviewed head.
- Close an issue only with evidence from the build or staging. A PR body or commit that says it closes an issue will close it when `dev` reaches `main`, checked or not, so write "Refs" until the check is done.

## Questions for the owner

1. May a staging test workspace be created for #252?
2. Who signs in again on staging for #138, and which second account can be used?
