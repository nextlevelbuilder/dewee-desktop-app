#!/usr/bin/env bash
# Drives the built Dewee.app on a real macOS desktop through System Events (accessibility)
# and checks that Cmd+Q, Cmd+W, the window's close button and the Dock's Quit ask before
# unsent work is lost.
# Every checklist item prints one PASS or FAIL line; the script exits non-zero on any FAIL.
#
# Usage: macos-quit.sh <path to Dewee.app> <output dir>
#
# Needs a logged-in macOS desktop whose shell may use accessibility, as GitHub's hosted
# macOS runners grant (checked first). The app must be a demo build (VITE_DEWEE_DEMO=1) so
# the composer works without a server. The checks read the English UI strings, so the app
# is started with an English argument domain (-AppleLanguages); nothing is written to its
# stored preferences.
#
# Limit: item 5 shows one prompt after two quick Cmd+Q presses, but cannot show that the
# second keystroke reached the app; a dropped keystroke looks the same as a single press.
set -uo pipefail

APP=${1:?usage: macos-quit.sh <Dewee.app> <output dir>}
OUT=${2:?usage: macos-quit.sh <Dewee.app> <output dir>}
AX="$(cd "$(dirname "$0")" && pwd)/ax.applescript"
mkdir -p "$OUT"
PLIST="$APP/Contents/Info.plist"
EXE_NAME=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$PLIST")
BUNDLE_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$PLIST")
EXE="$APP/Contents/MacOS/$EXE_NAME"
# Everything below kills processes matching this path, so it must name the real binary.
if [ -z "$EXE_NAME" ] || [ ! -x "$EXE" ]; then
  echo "no app executable found in $APP (CFBundleExecutable: '$EXE_NAME')"
  exit 2
fi

# UI strings (packages/app-core/src/features/conversation/messages.ts, the shell's rail).
TITLE="Close Dewee with unsent messages, drafts or files?"
STAY="=Stay"
DISCARD="=Discard and close"
CHAT_LINK="=Chat"
SETTINGS_LINK="=Settings"
TEXT="unsent draft from the macos runner"
# With nothing unsent, Cmd+Q must end the process within this many seconds.
QUIT_LIMIT=1.5

FAILS=0
RESULTS=()
PID=""
SCENARIO=""
SHOTS=0
EXIT_STATUS=""
GONE_AFTER=""
# What the last check saw; the check functions set it and return 0 on pass.
DETAIL=""

# Never leave the app running, whatever ends the script.
trap 'if [ -n "$PID" ]; then kill "$PID" 2>/dev/null; fi' EXIT

log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
ax() { osascript "$AX" "$@" 2>&1; }
now() { perl -MTime::HiRes=time -e 'printf "%.2f\n", time'; }
since() { perl -e "printf '%.1f', $(now) - $1"; }
# A child that exited but was not reaped yet still answers `kill -0`, so read its state.
alive() { [ -n "$PID" ] && ps -o stat= -p "$PID" 2>/dev/null | grep -qv Z; }
running() { if alive; then echo yes; else echo no; fi; }
leftovers() { pgrep -fl "$EXE" || true; }
num_is() { [ "$1" -eq "$2" ] 2>/dev/null; }
shot() {
  SHOTS=$((SHOTS + 1))
  local f
  f=$(printf '%s/%02d-%s.png' "$OUT" "$SHOTS" "$1")
  if screencapture -x "$f"; then log "screenshot $(basename "$f")"; else log "screenshot $1 failed"; fi
}
dump() {
  if alive; then
    ax dump "$PID" >"$OUT/ax-$1.txt"
    log "accessibility tree saved to ax-$1.txt"
  fi
}
# Open prompts: each has exactly one "Discard and close" button.
prompts() { ax count "$PID" AXButton "$DISCARD"; }

record() { # item, PASS or FAIL, detail
  local line="$2 item $1: $3"
  RESULTS+=("$line")
  log "$line"
  if [ "$2" != PASS ]; then
    FAILS=$((FAILS + 1))
    shot "fail-item-$1"
    dump "fail-item-$1"
  fi
}

wait_gone() { # timeout seconds, start time; sets EXIT_STATUS and GONE_AFTER
  local limit=$1 t0=$2
  while alive; do
    if perl -e "exit !($(now) - $t0 > $limit)"; then return 1; fi
    sleep 0.1
  done
  GONE_AFTER=$(perl -e "printf '%.1f', $(now) - $t0")
  wait "$PID"
  EXIT_STATUS=$?
  log "[$SCENARIO] pid $PID ended after ${GONE_AFTER}s with status $EXIT_STATUS"
  # Reaped: forget it, so the exit trap can never signal a reused pid.
  PID=""
  return 0
}

launch() { # scenario name
  SCENARIO=$1
  if [ -n "$(leftovers)" ]; then
    log "stopping leftover app processes: $(leftovers)"
    pkill -f "$EXE"
    sleep 2
  fi
  "$EXE" -AppleLanguages '(en-US)' >>"$OUT/app-$SCENARIO.log" 2>&1 &
  PID=$!
  log "[$SCENARIO] launched pid $PID"
  local i
  for i in $(seq 1 60); do
    num_is "$(ax windows "$PID")" 1 && break
    alive || {
      log "the app exited while starting"
      return 1
    }
    sleep 1
  done
  log "frontmost: $(ax front "$PID")"
  # The web content is ready once the rail's Chat link is in the accessibility tree.
  for i in $(seq 1 45); do
    [ "$(ax count "$PID" AXLink "$CHAT_LINK")" -ge 1 ] 2>/dev/null && return 0
    sleep 1
  done
  log "the Chat link never appeared in the accessibility tree"
  dump "launch-$SCENARIO"
  shot "launch-$SCENARIO"
  return 1
}

# Ends a scenario's app without judging it: Cmd+Q then Discard, else a signal.
stop_app() {
  alive || return 0
  ax keys "$PID" cmd-q >/dev/null
  sleep 1.5
  ax press "$PID" AXButton "$DISCARD" >/dev/null
  wait_gone 10 "$(now)" && return 0
  log "[$SCENARIO] still running after Discard: sending SIGTERM"
  kill "$PID" 2>/dev/null
  wait_gone 10 "$(now)" || {
    kill -9 "$PID" 2>/dev/null
    wait "$PID" 2>/dev/null
    PID=""
  }
}

composer_has() { # text
  local v
  v=$(ax value "$PID" AXTextArea "")
  log "composer value: '$v'"
  [[ "$v" == *"$1"* ]]
}

composer_empty() {
  local v
  v=$(ax value "$PID" AXTextArea "")
  log "composer value: '$v'"
  [ -z "$v" ]
}

open_chat() { # text to leave unsent in the composer, or '' to leave it empty
  local r n=0 i
  r=$(ax press "$PID" AXLink "$CHAT_LINK")
  [ "$r" = pressed ] || {
    log "could not press the Chat link: $r"
    return 1
  }
  for i in $(seq 1 20); do
    n=$(ax count "$PID" AXTextArea "")
    [ "$n" -ge 1 ] 2>/dev/null && break
    sleep 1
  done
  [ "$n" -ge 1 ] 2>/dev/null || {
    log "no composer appeared"
    dump "no-composer-$SCENARIO"
    return 1
  }
  [ -z "$1" ] && return 0
  log "composer focused: $(ax focus "$PID" AXTextArea "")"
  log "typing: $(ax keys "$PID" "type:$1")"
  sleep 0.5
  composer_has "$1"
}

# The Dock's Quit, the way the Dock sends it: a quit Apple event to the process, which
# AppKit turns into `terminate:` (not the app menu's Quit item). Logging out, restarting and
# shutting down end apps the same way. Prints whether the event was sent.
quit_event() {
  osascript -l JavaScript -e "ObjC.import('AppKit'); \$.NSRunningApplication.runningApplicationWithProcessIdentifier($PID).terminate" 2>&1
}

# A close trigger with unsent work shows the prompt, and the app stays (item 1 shape).
prompt_shows() { # cmd-q, cmd-w, close-button or quit-event
  local r n title
  case $1 in
    close-button) r=$(ax close-button "$PID") ;;
    quit-event) r=$(quit_event) ;;
    *) r=$(ax keys "$PID" "$1") ;;
  esac
  sleep 2
  n=$(prompts)
  title=$(ax count "$PID" '*' "$TITLE")
  DETAIL="$1 ($r): prompts=$n, elements with the prompt title=$title, running=$(running)"
  alive && num_is "$n" 1 && [ "$title" -ge 1 ] 2>/dev/null
}

# Stay closes the prompt and keeps the app and the text (item 2 shape).
stay_keeps() {
  local r n kept=no
  r=$(ax press "$PID" AXButton "$STAY")
  sleep 1
  n=$(prompts)
  composer_has "$TEXT" && kept=yes
  DETAIL="Stay ($r): prompts after=$n, running=$(running), text kept=$kept"
  alive && num_is "$n" 0 && [ $kept = yes ]
}

# Discard ends the app with a clean exit and no process left (item 3 shape).
discard_quits() {
  local r t0 left
  t0=$(now)
  r=$(ax press "$PID" AXButton "$DISCARD")
  if ! wait_gone 15 "$t0"; then
    DETAIL="Discard ($r): still running 15s later"
    return 1
  fi
  left=$(leftovers)
  DETAIL="Discard ($r): ended after ${GONE_AFTER}s with status $EXIT_STATUS, leftover processes: ${left:-none}"
  num_is "$EXIT_STATUS" 0 && [ -z "$left" ]
}

# Runs checks in order, stopping at the first failure; ITEM_OK and ITEM_DETAIL hold the outcome.
ITEM_OK=yes
ITEM_DETAIL=""
step() { # check function and its argument
  [ $ITEM_OK = yes ] || return 1
  if "$@"; then ITEM_DETAIL="$ITEM_DETAIL$DETAIL; "; else
    ITEM_DETAIL="${ITEM_DETAIL}FAILED $DETAIL; "
    ITEM_OK=no
  fi
}
begin_item() {
  ITEM_OK=yes
  ITEM_DETAIL=""
}
end_item() { # item
  if [ $ITEM_OK = yes ]; then record "$1" PASS "$ITEM_DETAIL"; else record "$1" FAIL "$ITEM_DETAIL"; fi
}

# ---------------------------------------------------------------- preflight
log "macOS $(sw_vers -productVersion) $(uname -m), bash $BASH_VERSION; app $EXE ($BUNDLE_ID)"
system_profiler SPDisplaysDataType 2>/dev/null | grep -E 'Resolution|UI Looks like' | sed 's/^ */display: /'
for db in "$HOME/Library/Application Support/com.apple.TCC/TCC.db" "/Library/Application Support/com.apple.TCC/TCC.db"; do
  log "TCC grants in $db:"
  sqlite3 "$db" "select service, client, auth_value from access where service in ('kTCCServiceAccessibility','kTCCServicePostEvent','kTCCServiceScreenCapture','kTCCServiceAppleEvents')" 2>&1 | sed 's/^/  /'
done
TRUSTED=$(ax trusted)
log "System Events UI scripting enabled for this shell: $TRUSTED"
shot preflight
if [ "$TRUSTED" != true ]; then
  log "BLOCKED: System Events has no accessibility access here; nothing can be driven"
  exit 2
fi

# ------------------------------------------- items 1-3: Cmd+Q with unsent work
if launch cmd-q && open_chat "$TEXT"; then
  shot cmd-q-unsent-typed
  log "menus and Quit key equivalent:"
  ax quit-item "$PID"
  begin_item
  step prompt_shows cmd-q
  shot cmd-q-prompt
  end_item 1
  begin_item
  if prompts | grep -qx 1; then step stay_keeps; else
    DETAIL="no prompt was open to answer with Stay"
    step false
  fi
  shot cmd-q-after-stay
  end_item 2
  begin_item
  step prompt_shows cmd-q
  step discard_quits
  shot cmd-q-after-discard
  end_item 3
else
  for i in 1 2 3; do record "$i" FAIL "harness: could not open the chat with unsent text"; done
fi
stop_app

# ------------------------------------------- item 4: Cmd+Q with nothing unsent
if launch nothing-unsent && open_chat "" && composer_empty; then
  shot nothing-unsent
  # The first Cmd+Q of a fresh process: later ones can be faster, so it must be this one.
  # Nothing answers for the user from here on, so a prompt would keep the app open. The
  # process is watched alone first, so the time is not delayed by accessibility reads. The
  # app is brought forward first, and the clock starts inside the helper just before the
  # keystroke, so neither activation nor osascript start-up is counted.
  front=$(ax front "$PID")
  out=""
  [ "$front" = true ] && out=$(ax keys-timed "$PID" cmd-q)
  t0=${out%% *}
  r=${out#* }
  sent=no
  if [[ "$t0" =~ ^[0-9]+\.[0-9]+$ ]]; then
    sent=yes
    t_keys=$(since "$t0")
  fi
  if [ "$front" != true ]; then
    record 4 FAIL "harness: the app could not be brought forward (front: $front)"
  elif [ $sent = no ]; then
    record 4 FAIL "harness: no keystroke was sent (${out:-no output})"
  elif wait_gone "$QUIT_LIMIT" "$t0"; then
    left=$(leftovers)
    d="Cmd+Q ($r) returned at ${t_keys}s; the process ended at ${GONE_AFTER}s (limit ${QUIT_LIMIT}s) with status $EXIT_STATUS, no input given, leftover processes: ${left:-none}"
    if num_is "$EXIT_STATUS" 0 && [ -z "$left" ]; then record 4 PASS "$d"; else record 4 FAIL "$d"; fi
  else
    # Too slow or held open: record what is on screen, then how long it took, if it ends.
    shot nothing-unsent-after-cmd-q
    n=$(prompts)
    [[ "$n" =~ ^[0-9]+$ ]] || n="no app UI"
    d="Cmd+Q ($r) returned at ${t_keys}s; still running at ${QUIT_LIMIT}s; prompts=$n read at $(since "$t0")s"
    if wait_gone 10 "$t0"; then
      record 4 FAIL "$d; the process ended at ${GONE_AFTER}s with status $EXIT_STATUS"
    else
      record 4 FAIL "$d; still running 10s after Cmd+Q"
    fi
  fi
else
  record 4 FAIL "harness: could not open the chat with an empty composer"
fi
stop_app

# ------------------------------------------- item 5: Cmd+Q twice quickly
if launch cmd-q-twice && open_chat "$TEXT"; then
  begin_item
  r=$(ax keys "$PID" cmd-q-twice)
  sleep 2
  n=$(prompts)
  shot cmd-q-twice-prompt
  DETAIL="two Cmd+Q 0.1s apart ($r): prompts=$n, running=$(running)"
  if alive && num_is "$n" 1; then step true; else step false; fi
  # Stay must close the one prompt for good: none is left behind for the first request.
  step stay_keeps
  end_item 5
else
  record 5 FAIL "harness: could not open the chat with unsent text"
fi
stop_app

# ------------------------------------------- item 6: Cmd+Q while minimized
if launch minimized && open_chat "$TEXT"; then
  ax minimize "$PID" >/dev/null
  sleep 1.5
  before=$(ax minimized "$PID")
  shot minimized
  if [ "$before" != true ]; then
    record 6 FAIL "harness: the window did not minimize (AXMinimized=$before)"
  else
    begin_item
    # Not brought forward first: activating the app could restore the window itself, so
    # Cmd+Q goes only to an app that is still frontmost after minimizing.
    r=$(ax keys-as-is "$PID" cmd-q)
    sleep 2.5
    after=$(ax minimized "$PID")
    n=$(prompts)
    shot minimized-cmd-q-prompt
    DETAIL="AXMinimized before=$before; Cmd+Q ($r): AXMinimized after=$after, prompts=$n, running=$(running)"
    if alive && [ "$after" = false ] && num_is "$n" 1; then step true; else step false; fi
    step stay_keeps
    end_item 6
  fi
else
  record 6 FAIL "harness: could not open the chat with unsent text"
fi
stop_app

# ------------------------------------------- item 7: Cmd+W and the red close button
begin_item
if launch close-window && open_chat "$TEXT"; then
  step prompt_shows cmd-w
  shot cmd-w-prompt
  step stay_keeps
  step prompt_shows close-button
  shot close-button-prompt
  step stay_keeps
  step prompt_shows close-button
  step discard_quits
else
  DETAIL="harness: could not open the chat with unsent text (close button run)"
  step false
fi
stop_app
if [ $ITEM_OK = yes ]; then
  if launch close-window-discard && open_chat "$TEXT"; then
    step prompt_shows cmd-w
    step discard_quits
  else
    DETAIL="harness: could not open the chat with unsent text (Cmd+W discard run)"
    step false
  fi
  stop_app
fi
end_item 7

# ------------------------------------------- item 8: the Dock's Quit with unsent work
if launch quit-event && open_chat "$TEXT"; then
  begin_item
  step prompt_shows quit-event
  shot quit-event-prompt
  step stay_keeps
  step prompt_shows quit-event
  step discard_quits
  end_item 8
else
  record 8 FAIL "harness: could not open the chat with unsent text"
fi
stop_app

# ------------------------------------------- item 9: the Dock's Quit with nothing unsent
# Nothing would be lost, so the app must end without asking: a logout or shutdown must not
# be held back by an app with nothing to save.
if launch quit-event-clean && open_chat "" && composer_empty; then
  t0=$(now)
  r=$(quit_event)
  if wait_gone 5 "$t0"; then
    left=$(leftovers)
    d="quit event ($r): the process ended at ${GONE_AFTER}s with status $EXIT_STATUS, no input given, leftover processes: ${left:-none}"
    if num_is "$EXIT_STATUS" 0 && [ -z "$left" ]; then record 9 PASS "$d"; else record 9 FAIL "$d"; fi
  else
    shot quit-event-clean-still-running
    record 9 FAIL "quit event ($r): still running 5s later; prompts=$(prompts)"
  fi
else
  record 9 FAIL "harness: could not open the chat with an empty composer"
fi
stop_app

# ------------------------------------------- item 10: the Dock's Quit after moving to Settings
# Moving between screens stays in the same page, so the unsent work is still reported.
if launch quit-event-route && open_chat "$TEXT"; then
  begin_item
  r=$(ax press "$PID" AXLink "$SETTINGS_LINK")
  sleep 1.5
  DETAIL="Settings link ($r)"
  if [ "$r" = pressed ]; then step true; else step false; fi
  step prompt_shows quit-event
  shot quit-event-route-prompt
  end_item 10
else
  record 10 FAIL "harness: could not open the chat with unsent text"
fi
stop_app

# ---------------------------------------------------------------- summary
log "leftover app processes at the end: $(leftovers)"
echo
echo "macOS quit guard checklist:"
printf '  %s\n' "${RESULTS[@]}" | tee "$OUT/results.txt"
if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS item(s) failed"
  exit 1
fi
echo "all items passed"
