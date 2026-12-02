#!/usr/bin/env bash
# Two accounts on one Linux computer: the app's account runs the sign-in listener, a
# second account tries it. Values are dummies; nothing secret is used or printed.
set -uo pipefail
cd apps/desktop/src-tauri
cat ../../../.github/qa/probe-module.rs >> src/auth/loopback.rs
cat ../../../.github/qa/storm-after.rs >> src/auth/peer.rs
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

sudo useradd -m qaother
ME=$(id -u); OTHER=$(id -u qaother)
check "two distinct accounts, the app's not root ($ME vs $OTHER)" '[ "$ME" != "$OTHER" ] && [ "$ME" != 0 ]'

export QA_DIR=/tmp/qa
rm -rf "$QA_DIR"; mkdir -p "$QA_DIR/bin"; chmod 755 "$QA_DIR"
STATE=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
(umask 077; echo "$STATE" > "$QA_DIR/state")
OD=/tmp/qa-other
sudo rm -rf "$OD"; sudo mkdir -p "$OD"
# Worst case: the second account is handed the state through its own file.
echo "$STATE" | sudo tee "$OD/state" >/dev/null
echo "qa-control-marker" | sudo tee "$OD/control" >/dev/null
sudo cp ../../../.github/qa/*.py "$OD/"
sudo chown -R qaother "$OD"; sudo chmod 700 "$OD"
asother() { sudo -n -u qaother "$@"; }
# Processes whose arguments contain the pattern in file $1, as the second account sees them.
scan() { asother sh -c 'grep -l -a -F -f "$1" /proc/[0-9]*/cmdline 2>/dev/null | wc -l' sh "$1"; }

sh -c 'sleep 30' qa-control-marker & CTRL=$!
sleep 0.5
check "control: the second account can read this account's process arguments" '[ "$(scan "$OD/control")" -ge 1 ]'
kill "$CTRL"

# The opener the app calls finds this one first; it records what it was given and then
# acts as the browser.
cat > "$QA_DIR/bin/xdg-open" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" > "$QA_DIR/opener-argv"
i=0
while [ ! -f "$QA_DIR/go" ] && [ $i -lt 900 ]; do sleep 0.1; i=$((i+1)); done
curl -sS -i --max-time 5 "$1" > "$QA_DIR/runner-start.txt" 2>&1
EOF
chmod 755 "$QA_DIR/bin/xdg-open"

listen() {
  rm -f "$QA_DIR"/{port,outcome,go,opener-argv,start-url,opener,runner-start.txt}
  QA_MODE=$1 PATH="$QA_DIR/bin:$PATH" cargo test --lib qa_linux_listener -- --ignored > "$QA_DIR/listener-$1.log" 2>&1 &
  LPID=$!
  for _ in $(seq 1 600); do [ -f "$QA_DIR/port" ] && break; sleep 0.1; done
  PORT=$(cat "$QA_DIR/port")
  for _ in $(seq 1 100); do [ -f "$QA_DIR/opener-argv" ] && break; sleep 0.1; done
}
nothing() { # curl exit code and output: no byte came back
  [ "$1" = 52 ] || [ "$1" = 56 ]; }

two_accounts() { # $1 lookup mode
echo "== two accounts, lookup: $1"
listen "$1"
check "the opener got only the start address" '[ "$(cat "$QA_DIR/opener-argv")" = "http://127.0.0.1:$PORT/start" ]'
check "no process argument carries the state while the opener runs" '[ "$(scan "$OD/state")" -eq 0 ]'
out=$(asother curl -sS -i --max-time 5 "http://127.0.0.1:$PORT/start" 2>/dev/null); rc=$?
check "second account, /start: no answer (curl $rc)" 'nothing $rc && [ -z "$out" ]'
out=$(asother curl -g -sS -i --max-time 5 "http://[::ffff:127.0.0.1]:$PORT/start" 2>/dev/null); rc=$?
check "second account, /start over a dual-stack socket: no answer (curl $rc)" 'nothing $rc && [ -z "$out" ]'
out=$(asother sh -c 'curl -sS -i --max-time 5 "http://127.0.0.1:$1/callback?code=dfc_other&state=$(cat /tmp/qa-other/state)"' sh "$PORT" 2>/dev/null); rc=$?
check "second account, callback with the exact state: no answer (curl $rc)" 'nothing $rc && [ -z "$out" ]'
n4=$(asother python3 "$OD/raw.py" 4 "$PORT" "$OD/state" "/callback?code=dfc_other&state=STATE")
n6=$(asother python3 "$OD/raw.py" 6 "$PORT" "$OD/state" "/callback?code=dfc_other&state=STATE")
check "second account, raw sockets (IPv4 $n4 bytes, dual-stack $n6 bytes)" '[ "$n4" = 0 ] && [ "$n6" = 0 ]'
check "the wait goes on" '[ ! -f "$QA_DIR/outcome" ] && kill -0 $LPID'
out=$(curl -g -sS -i --max-time 5 -H "Host: 127.0.0.1:$PORT" "http://[::ffff:127.0.0.1]:$PORT/start" 2>&1)
check "this account, /start over a dual-stack socket: 302" '[[ "$out" == "HTTP/1.1 302 Found"* ]]'
for host in "localhost:$PORT" "127.0.0.1" "127.0.0.1:1" "127.0.0.1:$PORT.evil.example"; do
  out=$(curl -sS -i --max-time 5 -H "Host: $host" "http://127.0.0.1:$PORT/start" 2>&1)
  check "this account, /start with Host '$host': 400" '[[ "$out" == "HTTP/1.1 400"* ]]'
done
out=$(printf 'GET /start HTTP/1.1\r\nHost: 127.0.0.1:%s\r\nHost: 127.0.0.1:%s\r\n\r\n' "$PORT" "$PORT" | curl -sS --max-time 5 telnet://127.0.0.1:$PORT 2>&1 | head -1)
check "this account, /start with two Host headers: 400" '[[ "$out" == "HTTP/1.1 400"* ]]'
out=$(printf 'GET /start HTTP/1.1\r\nhOsT:\t127.0.0.1:%s \r\n\r\n' "$PORT" | curl -sS --max-time 5 telnet://127.0.0.1:$PORT 2>&1 | head -1)
check "this account, /start with odd-case Host and padding: 302" '[[ "$out" == "HTTP/1.1 302"* ]]'
touch "$QA_DIR/go"
for _ in $(seq 1 100); do [ -s "$QA_DIR/runner-start.txt" ] && break; sleep 0.1; done
R="$QA_DIR/runner-start.txt"
check "this account's browser, /start: 302 to the sign-in address" 'head -1 "$R" | grep -q "^HTTP/1.1 302 Found" && grep -qF "Location: https://issuer.example/oauth/client/authorize?code_challenge=qa&state=$STATE" "$R"'
check "302 headers: no-store, no-referrer, no cookie" 'grep -q "^Cache-Control: no-store" "$R" && grep -q "^Referrer-Policy: no-referrer" "$R" && ! grep -qi "^Set-Cookie" "$R"'
out=$(curl -sS -i --max-time 5 "http://127.0.0.1:$PORT/callback?code=dfc_ok&state=$STATE" 2>&1)
check "this account, callback: 200" '[[ "$out" == "HTTP/1.1 200"* ]]'
wait $LPID
check "the sign-in ended with this account's code" '[ "$(cat "$QA_DIR/outcome")" = "ok:dfc_ok" ]'
echo "opener call: $(cat "$QA_DIR/opener")"
}
two_accounts real
two_accounts proc

echo "== control: a check that accepts everyone"
listen control
out=$(asother curl -sS -i --max-time 5 "http://127.0.0.1:$PORT/start" 2>&1)
check "control: second account reaches /start (302)" '[[ "$out" == "HTTP/1.1 302 Found"* ]]'
out=$(asother sh -c 'curl -sS -i --max-time 5 "http://127.0.0.1:$1/callback?code=dfc_other&state=$(cat /tmp/qa-other/state)"' sh "$PORT" 2>&1)
check "control: second account's callback is answered" '[[ "$out" == "HTTP/1.1 200"* ]]'
touch "$QA_DIR/go"
wait $LPID
check "control: that ended the wait" '[ "$(cat "$QA_DIR/outcome")" = "ok:dfc_other" ]'

# $1 tree (head/base), $2 mode, $3 label, $4 flooding (yes/no), $5 target (callback/start)
flood() {
  rm -f "$QA_DIR/port" "$QA_DIR/flood-result" "$QA_DIR/stop"
  local FPID="" dir=.
  [ "$1" = base ] && dir=/tmp/base/apps/desktop/src-tauri
  if [ "$4" = yes ]; then
    asother python3 "$OD/flood.py" "$QA_DIR/port" "$QA_DIR/stop" > "$QA_DIR/flood.log" 2>&1 & FPID=$!
  fi
  (cd "$dir" && QA_MODE=$2 QA_TARGET=${5:-callback} cargo test --lib qa_linux_flood -- --ignored > "$QA_DIR/flood-test.log" 2>&1)
  touch "$QA_DIR/stop"
  [ -n "$FPID" ] && wait "$FPID"
  echo "flood [$([ "$1" = base ] && echo before || echo after): $3]: $(cat "$QA_DIR/flood-result" 2>/dev/null || echo missing); $(cat "$QA_DIR/flood.log" 2>/dev/null)"
}
IPIDS=""
inflate() { # $1 sockets per holder, $2 holders
  asother rm -f "$OD/stop-inflate"
  for h in $(seq 1 "$2"); do
    asother rm -f "$OD/inflated-$h"
    asother python3 "$OD/inflate.py" "$1" "$OD/stop-inflate" "$OD/inflated-$h" $((2 + (h - 1) * 2)) & IPIDS="$IPIDS $!"
  done
  for h in $(seq 1 "$2"); do
    for _ in $(seq 1 1800); do asother test -f "$OD/inflated-$h" && break; sleep 0.1; done
  done
  echo "extra sockets held: $(for h in $(seq 1 "$2"); do asother cat "$OD/inflated-$h"; echo -n ' '; done); table rows: $(wc -l < /proc/net/tcp)"
}
deflate() { asother touch "$OD/stop-inflate"; for p in $IPIDS; do wait "$p"; done; IPIDS=""; }

echo "== build the listener before this fix (61d520b)"
git fetch -q --depth=1 origin 61d520b9aa6b2c4b3f8fe2a1f10912c097667a88
git worktree add -q --detach /tmp/base 61d520b9aa6b2c4b3f8fe2a1f10912c097667a88
cat ../../../.github/qa/probe-module.rs >> /tmp/base/apps/desktop/src-tauri/src/auth/loopback.rs
cat ../../../.github/qa/storm-before.rs >> /tmp/base/apps/desktop/src-tauri/src/auth/peer.rs
mkdir -p /tmp/base/apps/desktop/dist && echo '<!doctype html>' > /tmp/base/apps/desktop/dist/index.html
(cd /tmp/base/apps/desktop/src-tauri && cargo test --lib --no-run > /dev/null 2>&1) && echo "base built"
echo "== 16 checks back to back for 10 s, fake 50 ms table reads"
echo "storm [before]: $(cd /tmp/base/apps/desktop/src-tauri && cargo test --lib qa_storm -- --ignored --nocapture 2>&1 | grep '^storm:')"
echo "storm [after]: $(cargo test --lib qa_storm -- --ignored --nocapture 2>&1 | grep '^storm:')"

echo "== flood from the second account while this account's browser makes one request"
flood head real "exact lookup, flood, callback" yes
flood head proc "table lookup, flood, callback" yes
inflate 20000 1
for tree in base head; do
  flood $tree proc "table lookup, no flood, large table" no
  flood $tree proc "table lookup, flood, callback, large table" yes
  flood $tree proc "table lookup, flood, start page, large table" yes start
done
flood head real "exact lookup, flood, callback, large table" yes
deflate
inflate 50000 2
export QA_TRIALS=10
for tree in base head; do
  flood $tree proc "table lookup, no flood, very large table" no
  flood $tree proc "table lookup, flood, callback, very large table" yes
done
flood head real "exact lookup, flood, callback, very large table" yes
unset QA_TRIALS
deflate

exit $fail