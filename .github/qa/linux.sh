#!/usr/bin/env bash
# Two accounts on one Linux computer: the app's account runs the sign-in listener, a
# second account tries it. Values are dummies; nothing secret is used or printed.
set -uo pipefail
cd apps/desktop/src-tauri
export CARGO_TARGET_DIR="$PWD/target"
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

sudo useradd -m qaother
ME=$(id -u); OTHER=$(id -u qaother)
check "two distinct accounts, the app's not root ($ME vs $OTHER)" '[ "$ME" != "$OTHER" ] && [ "$ME" != 0 ]'
echo "kernel: $(uname -r)"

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
scan() { asother sh -c 'grep -l -a -F -f "$1" /proc/[0-9]*/cmdline 2>/dev/null | wc -l' sh "$1"; }

sh -c 'sleep 30' qa-control-marker & CTRL=$!
sleep 0.5
check "control: the second account can read this account's process arguments" '[ "$(scan "$OD/control")" -ge 1 ]'
kill "$CTRL"

cat > "$QA_DIR/bin/xdg-open" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" > "$QA_DIR/opener-argv"
i=0
while [ ! -f "$QA_DIR/go" ] && [ $i -lt 900 ]; do sleep 0.1; i=$((i+1)); done
curl -sS -i --max-time 5 "$1" > "$QA_DIR/runner-start.txt" 2>&1
EOF
chmod 755 "$QA_DIR/bin/xdg-open"

listen() {
  rm -f "$QA_DIR"/{port,outcome,go,opener-argv,start-url,opener,runner-start.txt,backend}
  QA_MODE=$1 PATH="$QA_DIR/bin:$PATH" cargo test --lib qa_linux_listener -- --ignored > "$QA_DIR/listener-$1.log" 2>&1 &
  LPID=$!
  for _ in $(seq 1 600); do [ -f "$QA_DIR/port" ] && break; sleep 0.1; done
  PORT=$(cat "$QA_DIR/port")
  for _ in $(seq 1 100); do [ -f "$QA_DIR/opener-argv" ] && break; sleep 0.1; done
}
nothing() { [ "$1" = 52 ] || [ "$1" = 56 ]; }

echo "== real check"
listen real
check "the lookup in use is the exact-socket one ($(cat "$QA_DIR/backend"))" '[ "$(cat "$QA_DIR/backend")" = sock_diag ]'
check "the opener got only the start address" '[ "$(cat "$QA_DIR/opener-argv")" = "http://127.0.0.1:$PORT/start" ]'
check "no process argument carries the state while the opener runs" '[ "$(scan "$OD/state")" -eq 0 ]'
out=$(asother curl -sS -i --max-time 5 "http://127.0.0.1:$PORT/start" 2>/dev/null); rc=$?
check "second account, /start: no answer (curl $rc)" 'nothing $rc && [ -z "$out" ]'
out=$(asother curl -g -sS -i --max-time 5 -H "Host: 127.0.0.1:$PORT" "http://[::ffff:127.0.0.1]:$PORT/start" 2>/dev/null); rc=$?
check "second account, /start over a dual-stack socket: no answer (curl $rc)" 'nothing $rc && [ -z "$out" ]'
out=$(asother sh -c 'curl -sS -i --max-time 5 "http://127.0.0.1:$1/callback?code=dfc_other&state=$(cat /tmp/qa-other/state)"' sh "$PORT" 2>/dev/null); rc=$?
check "second account, callback with the exact state: no answer (curl $rc)" 'nothing $rc && [ -z "$out" ]'
n4=$(asother python3 "$OD/raw.py" 4 "$PORT" "$OD/state" "/callback?code=dfc_other&state=STATE")
n6=$(asother python3 "$OD/raw.py" 6 "$PORT" "$OD/state" "/callback?code=dfc_other&state=STATE")
check "second account, raw sockets (IPv4 $n4 bytes, dual-stack $n6 bytes)" '[ "$n4" = 0 ] && [ "$n6" = 0 ]'
check "the wait goes on" '[ ! -f "$QA_DIR/outcome" ] && kill -0 $LPID'
out=$(curl -g -sS -i --max-time 5 -H "Host: 127.0.0.1:$PORT" "http://[::ffff:127.0.0.1]:$PORT/start" 2>&1)
check "this account, /start over a dual-stack socket: 302" '[[ "$out" == "HTTP/1.1 302 Found"* ]]'
out=$(curl -sS -i --max-time 5 -H "Host: dummy.example:$PORT" "http://127.0.0.1:$PORT/start" 2>&1)
check "this account, /start under another Host: 400" '[[ "$out" == "HTTP/1.1 400"* ]]'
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

echo "== control: a check that accepts everyone"
listen control
out=$(asother curl -sS -i --max-time 5 "http://127.0.0.1:$PORT/start" 2>&1)
check "control: second account reaches /start (302)" '[[ "$out" == "HTTP/1.1 302 Found"* ]]'
out=$(asother sh -c 'curl -sS -i --max-time 5 "http://127.0.0.1:$1/callback?code=dfc_other&state=$(cat /tmp/qa-other/state)"' sh "$PORT" 2>&1)
check "control: second account's callback is answered" '[[ "$out" == "HTTP/1.1 200"* ]]'
touch "$QA_DIR/go"
wait $LPID
check "control: that ended the wait" '[ "$(cat "$QA_DIR/outcome")" = "ok:dfc_other" ]'

# One flood row. $1 label, $2 flood processes (0 = none), $3 the directory to run in,
# then the environment for the measurement.
row() {
  local label=$1 procs=$2 where=$3; shift 3
  rm -f "$QA_DIR/port" "$QA_DIR/flood-result" "$QA_DIR/stop"
  local pids=()
  for i in $(seq 1 "$procs"); do
    asother python3 "$OD/flood.py" "$QA_DIR/port" "$QA_DIR/stop" > "$QA_DIR/flood-$i.log" 2>&1 & pids+=($!)
  done
  (cd "$where" && env "$@" cargo test --lib qa_linux_flood -- --ignored > "$QA_DIR/row.log" 2>&1) || tail -20 "$QA_DIR/row.log"
  touch "$QA_DIR/stop"
  for p in "${pids[@]}"; do wait "$p"; done
  local made=""; for i in $(seq 1 "$procs"); do made="$made $(cat "$QA_DIR/flood-$i.log")"; done
  echo "ROW [$label]: $(cat "$QA_DIR/flood-result" 2>/dev/null || echo missing);$made"
}

echo "== build the listener before the account check (a07567d) and the PR head before this fix (2f57401)"
git fetch -q --depth=1 origin a07567d9ee604a8403a675d6a174fcb91273d218 2f5740118c2eaddb3dc3e2f34dd1ed89fd687406
git worktree add -q --detach /tmp/base a07567d9ee604a8403a675d6a174fcb91273d218
git worktree add -q --detach /tmp/head 2f5740118c2eaddb3dc3e2f34dd1ed89fd687406
cat ../../../.github/qa/base-flood.rs >> /tmp/base/apps/desktop/src-tauri/src/auth/loopback.rs
cat ../../../.github/qa/head-qa.rs >> /tmp/head/apps/desktop/src-tauri/src/auth/loopback.rs
sed -i 's/qa_base_flood/qa_linux_flood/' /tmp/base/apps/desktop/src-tauri/src/auth/loopback.rs
for d in /tmp/base /tmp/head; do
  mkdir -p $d/apps/desktop/dist && echo '<!doctype html>' > $d/apps/desktop/dist/index.html
  (cd $d/apps/desktop/src-tauri && cargo test --lib --no-run > /dev/null 2>&1) && echo "built $d"
done
B=/tmp/base/apps/desktop/src-tauri; H=/tmp/head/apps/desktop/src-tauri; F=$PWD

run_rows() { # $1 table label
  local t=$1
  row "before the PR, no flood, $t" 0 "$B"
  row "before the PR, flood, callback, $t" 1 "$B"
  row "before the PR, 4x flood, callback, $t" 4 "$B"
  row "PR head 2f57401, flood, callback, $t" 1 "$H" QA_MODE=real
  row "PR head 2f57401, flood, start page, $t" 1 "$H" QA_MODE=real QA_TARGET=start
  row "this fix, no flood, callback, $t" 0 "$F" QA_MODE=real
  row "this fix, flood, callback, $t" 1 "$F" QA_MODE=real
  row "this fix, flood, start page, $t" 1 "$F" QA_MODE=real QA_TARGET=start
  row "this fix, 4x flood, callback, $t" 4 "$F" QA_MODE=real
  row "this fix, 4x flood, start page, $t" 4 "$F" QA_MODE=real QA_TARGET=start
  row "this fix, table fallback forced, flood, callback, $t" 1 "$F" QA_MODE=proc
  row "this fix, table fallback forced, flood, start page, $t" 1 "$F" QA_MODE=proc QA_TARGET=start
  row "this fix, accept-all control, flood, callback, $t" 1 "$F" QA_MODE=control
}

echo "== flood from the second account while this account's browser makes one request"
run_rows "normal table"
asother python3 "$OD/inflate.py" 20000 "$OD/stop-inflate" "$OD/inflated" & IPID=$!
for _ in $(seq 1 600); do asother test -f "$OD/inflated" && break; sleep 0.1; done
echo "second account holds $(asother cat "$OD/inflated") extra sockets; table rows: $(wc -l < /proc/net/tcp)"
run_rows "large table"
asother touch "$OD/stop-inflate"; wait $IPID

exit $fail