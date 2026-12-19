# Handoff: desktop stable v0.1.0 and the remaining backlog (2026-12-19 14:35 ICT)

This is the continuation contract for the next session. Each item below has four parts: its current state, the intent, the approach, and a Definition of Done (DoD) with the evidence that proves it. An item is done only when every DoD line holds and its evidence is posted on the linked issue or PR.

## State at handoff

- **Desktop stable has not shipped yet.** No non-prerelease desktop release exists. The newest build is the prerelease `v0.1.0-beta.138` (2026-12-18).
- **Promotion PR #412** (`dev` → `main`) is still a draft. Its checks are green. `main` is 47 commits behind `dev`.
- **Desktop `dev` is frozen** until #412 is merged into `main`. Only stable-blocker fixes may merge. Two PRs merged during the freeze anyway: #370 (docs, 12-18) and #427 (mini-app Google sources, 12-18). The #412 tree therefore differs from the tree the stable evidence covered. See S3.
- **Server stable is published.** The upstream Dewee server stable `v3.72.1` was published 2026-12-18. The server line is now at `v3.73.0-beta.8`. The 2026-12-16 read-only baseline showed first-party clients enabled on production, so desktop sign-in should already work against production. This must be re-confirmed in S2.
- **Draft PRs held for the freeze:** #424 (accurate copy for a run's empty steps) and #425 (Inbox agent interaction cases). Both are QA-approved and their CI is green.
- **Closed or merged since the last handoff:**
  - #405 is closed with staging evidence on Chat web.
  - #421 reverted the Linux selftest fixture wait.
  - #423 merged the client side of #405.
- **No local work is uncommitted.** Every working branch is pushed.

## Working rules for this work

- Production actions need explicit owner approval in the release session, and a report right before each action. This covers the `dev` → `main` merge, every release dispatch from `main` and environment approvals. Restore tests never write over production.
- Run heavy builds and tests one at a time through `ak host gate -- <cmd>`.
- Another agent works on this repository in parallel. Fetch and re-check before every push.
- No force-push, no `--no-verify` and no history rewrite. To update a branch, merge `origin/dev` into it.
- Merge with `gh pr merge --squash --match-head-commit <sha>`. The only exception is #412, which is a merge commit.
- Every PR gets an independent QA review and green `ci-ok` and `pr-title` before it merges.
- Never use a Dewee connector that points at production for checks. Use read-only commands that the owner approved for the session.
- Jobs cancelled with zero steps ("not acquired by Runner") are runner starvation. Rerun only the failed jobs, once. If a job fails again, treat it as real.

---

## Part S — Stable v0.1.0 (tracking issue #411)

Do these in order. Each step depends on the previous one.

### S1. Physical Apple Silicon Mac check (#160, stable-blocker)

- **Owner:** human. This session cannot sign in or press keys on a physical Mac.
- **Intent:** CI no longer runs any test on arm64, because hosted arm64 runners do not start. This check is the only arm64 runtime evidence for v0.1.0.
- **Approach:** the owner follows `plans/261216-1729-stable-v0-1-0/mac-verification-prompt.md` on an M-series Mac with the signed build. Paste section 5 into Claude Code on the Mac, or do sections 1–4 by hand. The check covers:
  - first-press Cmd+Q latency;
  - the quit guard with unsent work;
  - the menus.
- **DoD:**
  - A comment on #160 gives the chip (from `uname -m` = `arm64`), the build version and the signature check result.
  - The same comment gives a PASS or FAIL for each check, with timings.
  - A FAIL on Cmd+Q latency or the quit guard blocks S4 until it is fixed or the owner explicitly accepts it on #411.

### S2. Desktop G1 journey and production sign-in (#188, #73)

- **Owner:** human for the signed-in run; the agent updates the records afterwards.
- **Intent:** G1 is the whole v0.1.0 promise: sign in, open a workspace, chat, history, stop, reattach and sign out. The web journey passed on staging. The desktop journey has never been run by a signed-in person.
- **Approach:**
  1. On the newest desktop beta, a person runs the steps listed in the last comment on #188:
     - sign in through the external browser;
     - chat with a streamed reply;
     - reload mid-answer and reattach;
     - stop;
     - history;
     - sign out.
  2. Re-confirm read-only that production runs the server stable line and still has first-party clients enabled.
- **DoD:**
  - A comment on #188 gives the build version, the OS and the result of each step, with screenshots that hide account details.
  - `plans/EVIDENCE.md` G1 rows are updated in a docs PR.
  - #73 and #188 are closed together.
  - Step 7 (trace tags) stays a recorded known gap unless the server exposes it.
  - The production confirmation is posted on #411: the server version and that first-party clients are on.

### S3. Re-verify and merge the promotion PR #412

- **Owner:** the agent prepares it; the owner merges.
- **Intent:** `main` must equal the `dev` tree that the evidence covers. #427 landed during the freeze, so the final tree is new.
- **Approach:**
  1. Fetch, and confirm the #412 head equals `origin/dev`.
  2. Read the #427 diff and decide whether it needs a beta smoke before stable. It touches the mini-apps that stable keeps behind flags. Record the decision on #411.
  3. Re-run CI on the final head and mark the PR ready.
  4. Report to the owner. The owner merges as a **merge commit, not a squash**.
- **DoD:**
  - `git diff origin/main origin/dev` is empty after the merge.
  - `ci-ok` is green on the merged head, including the `escape / webview2` and `density` jobs.
  - The merge is recorded on #411 with the commit SHA.

### S4. Public-beta rc.4 from `main`, then the in-app update

- **Owner:** the owner approves the dispatch; the agent monitors.
- **Intent:** exercise the signed release path and the updater on `main` before stable uses up signing quota.
- **Approach:**
  1. Dispatch the release workflow from `main` for rc.4.
  2. Watch every job, including `updater-manifest`.
  3. On a machine that has rc.3 installed, use the in-app update and check that it lands on rc.4.
- **DoD:**
  - Release `v0.1.0-rc.4` exists with signed macOS and Windows installers and a Linux AppImage.
  - Every release job is green; give the run link.
  - The update from rc.3 to rc.4 is shown with the version before and after.
  - Results are posted on #411.

### S5. Stable dispatch

- **Owner:** the owner approves the `stable-release` environment; the agent monitors.
- **Intent:** ship v0.1.0 as the "G1 preview" scope the owner accepted on #411. Everything outside G1 stays behind its capability flag.
- **Approach:**
  1. Check signing quota headroom.
  2. Dispatch stable from `main`. Expect that the MSI or manifest jobs may need one rerun.
  3. `web-production` stays enabled, so stable also deploys the web client. Smoke the production web sign-in right after the deploy.
- **DoD:**
  - The non-prerelease `v0.1.0` exists with signed installers and the stable updater manifest.
  - The release notes and README say "preview".
  - Production web sign-in works.
  - An installed beta or rc updates to `v0.1.0` on the stable channel.
  - #411 is closed with links to the run and the release.

---

## Part A — Right after #412 reaches `main` (the freeze lifts)

### A1. Merge #424: accurate copy for a run's empty steps

- **Intent:** the history steps panel must not say "no steps" in a way that reads as final while steps may still be on their way.
- **State:**
  - The PR was narrowed to copy only, and its QA approved it.
  - Matching steps to a reply by text has unavoidable failure cases. The real fix waits for upstream dewee#4283 (run id on assistant history rows); see C4.
  - Head is `7407c760`. All checks are green after one rerun of `escape / webview2`, which hit the known density flake.
- **Approach:**
  1. Merge `origin/dev` into the branch and push.
  2. Wait for green CI, mark the PR ready and squash-merge pinned to the head.
- **DoD:**
  - Merged, with the SHA commented on #336.
  - On the next desktop beta and web staging, a reply with no recorded steps shows the new EN and VI copy.
  - `run-steps.test.tsx` passes in CI.

### A2. Merge #425: Inbox agent interaction cases

- **Intent:** users see, open and resolve agent interaction cases in the Inbox through the upstream case routes, with honest conflict and denied states.
- **State:**
  - QA round 2 approved, and head is `47c74ebe`.
  - One low QA finding is still open: a detail read with an unexpected shape shows the "gone" copy instead of raising the unreadable-reply error.
- **Approach:**
  1. Fix the low finding in this PR, with a test, before merging. The triage rule is that QA findings are fixed in the same PR.
  2. Merge `origin/dev`, then get a fresh QA look at the delta.
  3. Wait for green CI and squash-merge pinned to the head.
- **DoD:**
  - The finding is fixed, with a test that feeds a wrong-shape detail and expects the unreadable state.
  - Merged.
  - On staging Chat web, a test case shows four things: it is listed, it opens, it resolves, and a stale resolve shows the conflict copy.
  - Flag-off and denied states show the unavailable copy.
  - Evidence is posted on #336.

### A3. Clean up local worktrees and branches

- **Approach:**
  1. Remove the worktrees `w10/inbox`, `w10/runids`, `wt9/dda-158` and `wt9/dda-186`, plus their merged branches.
  2. Check the other stale worktrees listed by `git worktree list` against merged PRs before removing them.
  3. Never remove a worktree with uncommitted changes without reading them first.
- **DoD:**
  - `git worktree list` shows only active work.
  - No unmerged commit was lost: `git branch --no-merged origin/dev` was reviewed before each delete.

---

## Part B — Merged but not yet verified on a real build

### B1. #158: mini-app WebRTC/preconnect egress closed

- **State:** merged in #414 and shipped in beta.133. The owner required it for stable.
- **Intent:** prove that a mini-app view cannot open WebRTC or preconnect to the network before any third-party view renders.
- **Approach:** on the desktop beta, open a mini-app panel with the frame policy enabled in a test workspace. Use the escape-test page that tries WebRTC and preconnect.
- **DoD:**
  - Escape tests in CI pass on WebView2, WKWebView and WebKitGTK; give the job links.
  - One manual run shows the attempts blocked.
  - #158 is closed with that evidence.

### B2. #186: reattach to a run still in flight after a reload

- **State:** test-only PR #409 merged. The web journey passed on staging. The desktop journey is not verified.
- **Approach:** fold this into the S2 signed-in desktop run (the reload mid-answer step).
- **DoD:** the S2 comment shows the reattach on desktop, and #186 is closed.

### B3. #404: approval expiry chip shows a date

- **State:** merged in #407, NOT TESTED on staging.
- **Approach:** on web staging, open an approval that expires in more than 24 hours.
- **DoD:** a screenshot shows the date and time (not a time alone) in EN and VI; #404 is closed.

---

## Part C — Follow-ups after stable

### C1. #422: flaky supervisor test

- **Test:** `the_server_switched_off_at_enrolment_stops_the_broker`, in `apps/desktop/src-tauri/src/computer_use/supervisor_tests.rs`.
- **Cause:** a race in the test design, not a safety bug. The fake server's `switch_on` defaults to true. A switch poll that completes after the enrolment `Off` failure sets `server_on` back to `Some(true)` before the test reads the state.
- **Approach:**
  - Make the fake server's switch state follow the enrolment `Off` in this test, so `switch_on = false`.
  - Add a sequence number to switch reads, so a stale poll result cannot overwrite a newer enrolment result. The second change also hardens production behaviour.
- **DoD:**
  - The test passes 200 consecutive runs locally (`cargo test -p <desktop crate> supervisor_tests -- --test-threads=1` in a loop through `ak host gate`).
  - A new test covers a stale poll that arrives after enrolment `Off` and expects the server to stay `Off`.
  - CI is green, and #422 is closed.

### C2. #419: Linux selftest races openbox startup

- **State:** the fixed `sleep 3` is back after the revert in #421.
- **Hypothesis from QA:** openbox sets `_NET_SUPPORTING_WM_CHECK` early, so waiting for that property is not enough. The map request then sits in the openbox queue.
- **Approach:**
  1. Reproduce in an Ubuntu 22.04 container first, with Xvfb and openbox started the same way as in CI.
  2. Replace the sleep with a readiness probe that maps a throwaway window and waits until it appears in `_NET_CLIENT_LIST`, with a bounded timeout and a clear error.
- **DoD:**
  - Local reproduction notes are on #419.
  - 20 consecutive green Linux selftest runs, from repeated dispatches or a temporary repeat matrix that is removed before merge.
  - No fixed sleep remains, and #419 is closed.

### C3. #410: treat only terminal run-status values as ended

- **Blocked on:** upstream dewee#4452, which adds the outcome of the last run to the run-status read.
- **Approach:** after #4452 is on staging, map the terminal values from the contract and keep non-terminal ones live. Add tests for each value and for an unknown value from an older server.
- **DoD:** tests pass, the web staging chat shows a live run as live after a reload, and #410 is closed.

### C4. Match history steps by run id (follow-up to #424)

- **Blocked on:** upstream dewee#4283.
- **Approach:** once history rows carry `run_id`, open a reply's steps by id and delete the text-window matching. Keep a fallback for older servers that shows the "steps unavailable" state; it must not guess.
- **DoD:**
  - A test covers two replies with identical text that open their own steps.
  - Staging shows correct steps after a reload.
  - The #336 checklist item is ticked.

### C5. #98: ask before quitting from the Dock, at logout and at shutdown

- **State:** the owner decided this is next after stable. The Dock path already passes on a real macOS runner (#209 items 8 and 9).
- **Approach:** finish logout and shutdown on macOS, Windows and Linux, using the existing quit-guard hook. Linux builds on the logout inhibitor already on `dev` (see #241).
- **DoD:**
  - On each OS, unsent work triggers a prompt at logout or shutdown, and nothing unsent means no prompt.
  - The evidence comes from CI e2e where possible and from a physical machine where not.
  - #98 is closed.

### C6. #148: spend caps edit and the at-limit state

- **Blocked on:** upstream `usage.caps_write`.
- **DoD:** cap edit works on staging through a typed operation, at 100% shows the limit state, and denied shows the read-only state.

---

## Part D — Product backlog, in order of user impact

Pick the next item only after Parts S and A are done. Re-scout each item before starting, because upstream may have changed.

1. **#372: everyday mobile-first PWA and simpler sign-in.** This is the largest user-facing gap.
   - Split it into slices: unlock Home, Approvals, Inbox and Rooms on the PWA; iOS voice input; offline cache; one-button sign-in.
   - Earlier work exists on `feat/372-one-button-sign-in`; check it against `dev` before reusing it.
   - **DoD per slice:** checked at 390 and 768 widths on a real mobile browser, installed as a PWA, with denied and offline states.
2. **#329: virtualized message list and the Right Inspector.**
   - **DoD:** a 5k-message room scrolls smoothly, measured with a trace; keyboard and focus are kept; reduced motion is respected.
3. **#336 remaining items: Whisper cards, Trace Inspector and Catch Me Up.** Each is one PR, with server capabilities checked first.
4. **#252: trusted approval detail and new-task dialog.**
   - Blocked on creating a test workspace on staging. That needs the owner's approval; the request is still open.
5. **#138: global search.**
   - Blocked on a fresh staging sign-in by the owner for the test account; the request is still open.
6. The remaining epics (#328, #212, #342 and the mini-app lanes #113–#121, #151, #175–#177) are post-MVP. Leave them until G2–G7 are planned.

For every item: claim the issue, use one worktree and branch from `dev`, open one PR, get independent QA and green CI, then squash-merge. Staging evidence goes on the issue before it is closed.

---

## Part E — Upstream and cross-repo notes

- **Server beta ship from a Windows host cannot pass the batch preflight.** Seven tests fail on the base with output that differs from run to run, and `build:self-hosted` uses a cmd.exe-incompatible inline env assignment. Ship from Linux or macOS, or dispatch `preflight-full-suite.yaml`. Details are in the 2026-12-17 beta-ship-log comment on dewee#1572.
- **Upstream issues the desktop waits on:** dewee#4283 (C4), dewee#4452 (C3), dewee#4427 (the server half of #405) and dewee#4429 (search flags). dewee#4433 and dewee#4410 are deferred until after stable, by owner decision.

### Staging test data to clean up

- The draft workflow "w9v-4427 publish check" has a pending approval that expires on its own around 2026-12-30. Leave it until dewee#4427 is verified, then delete it.
- Two chats are kept as evidence for #4410: "Write and verify team file w4410 marker A" and "w4410 chat B write file marker". Delete them only after #4410, #4422 and #4431 pass on staging.

---

## Open questions for the owner

1. #427 merged into the frozen `dev`. Does it need a beta smoke before stable, or is it accepted as flag-gated?
2. Approve creating a staging test workspace for #252.
3. Sign in again on staging for the #138 test account.
4. Is there enough signing quota for rc.4, stable and possible reruns?
