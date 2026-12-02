#!/usr/bin/env bash
# Two accounts on one Linux computer, the socket-table fallback forced, a table about five
# times the 20k baseline. Values are dummies; nothing secret is used or printed.
set -uo pipefail
cd apps/desktop/src-tauri
cat ../../../.github/qa/probe-module.rs >> src/auth/loopback.rs
cat ../../../.github/qa/storm-after.rs >> src/auth/peer.rs
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
echo "kernel $(uname -r); cpus $(nproc); head $(git rev-parse HEAD)"

sudo useradd -m qaother
ME=$(id -u); OTHER=$(id -u qaother)
check "two distinct accounts, the app's not root ($ME vs $OTHER)" '[ "$ME" != "$OTHER" ] && [ "$ME" != 0 ]'

export QA_DIR=/tmp/qa
rm -rf "$QA_DIR"; mkdir -p "$QA_DIR/bin"; chmod 755 "$QA_DIR"
STATE=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
(umask 077; echo "$STATE" > "$QA_DIR/state")
OD=/tmp/qa-other
sudo rm -rf "$OD"; sudo mkdir -p "$OD"
echo "$STATE" | sudo tee "$OD/state" >/dev/null
sudo cp ../../../.github/qa/*.py "$OD/"
sudo chown -R qaother "$OD"; sudo chmod 700 "$OD"
asother() { sudo -n -u qaother "$@"; }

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
nothing() { [ "$1" = 52 ] || [ "$1" = 56 ]; }

# Fail-closed at the large table: the second account gets nothing, this account gets in.
two_accounts_proc() {
echo "== two accounts, table lookup forced, $(wc -l < /proc/net/tcp) tcp rows, $(wc -l < /proc/net/tcp6) tcp6 rows"
listen proc
out=$(asother curl -sS -i --max-time 5 "http://127.0.0.1:$PORT/start" 2>/dev/null); rc=$?
check "second account, /start: no answer (curl $rc)" 'nothing $rc && [ -z "$out" ]'
out=$(asother curl -g -sS -i --max-time 5 "http://[::ffff:127.0.0.1]:$PORT/start" 2>/dev/null); rc=$?
check "second account, /start dual-stack: no answer (curl $rc)" 'nothing $rc && [ -z "$out" ]'
n4=$(asother python3 "$OD/raw.py" 4 "$PORT" "$OD/state" "/callback?code=dfc_other&state=STATE")
n6=$(asother python3 "$OD/raw.py" 6 "$PORT" "$OD/state" "/callback?code=dfc_other&state=STATE")
check "second account, callback with the exact state (IPv4 $n4 bytes, dual-stack $n6 bytes)" '[ "$n4" = 0 ] && [ "$n6" = 0 ]'
check "the wait goes on" '[ ! -f "$QA_DIR/outcome" ] && kill -0 $LPID'
out=$(curl -g -sS -i --max-time 5 -H "Host: 127.0.0.1:$PORT" "http://[::ffff:127.0.0.1]:$PORT/callback?code=dfc_ok&state=$STATE" 2>&1)
check "this account, dual-stack callback: 200" '[[ "$out" == "HTTP/1.1 200"* ]]'
touch "$QA_DIR/go"
wait $LPID
check "the sign-in ended with this account's code" '[ "$(cat "$QA_DIR/outcome")" = "ok:dfc_ok" ]'
}

# $1 mode, $2 label, $3 flooding (yes/no), $4 browser family (4/6)
flood() {
  rm -f "$QA_DIR/port" "$QA_DIR/flood-result" "$QA_DIR/stop"
  local FPID=""
  if [ "$3" = yes ]; then
    asother python3 "$OD/flood.py" "$QA_DIR/port" "$QA_DIR/stop" > "$QA_DIR/flood.log" 2>&1 & FPID=$!
  fi
  QA_MODE=$1 QA_FAMILY=$4 cargo test --lib qa_linux_flood -- --ignored > "$QA_DIR/flood-test.log" 2>&1
  touch "$QA_DIR/stop"
  [ -n "$FPID" ] && wait "$FPID"
  echo "flood [$2; browser IPv$4]: $(cat "$QA_DIR/flood-result" 2>/dev/null || echo missing); flood: $([ "$3" = yes ] && cat "$QA_DIR/flood.log" || echo none)"
  [ -f "$QA_DIR/flood-result" ] || tail -20 "$QA_DIR/flood-test.log"
}
IPIDS=""
inflate() { # $1 sockets per holder, $2 holders, $3 first holder index, $4 family
  asother rm -f "$OD/stop-inflate"
  for h in $(seq "$3" $(($3 + $2 - 1))); do
    asother rm -f "$OD/inflated-$h"
    asother python3 "$OD/inflate.py" "$1" "$OD/stop-inflate" "$OD/inflated-$h" $((2 + (h - 1) * 2)) "$4" & IPIDS="$IPIDS $!"
  done
  for h in $(seq "$3" $(($3 + $2 - 1))); do
    for _ in $(seq 1 1800); do asother test -f "$OD/inflated-$h" && break; sleep 0.1; done
    echo -n "holder $h: $(asother cat "$OD/inflated-$h") sockets; "
  done
  echo "tcp rows $(wc -l < /proc/net/tcp); tcp6 rows $(wc -l < /proc/net/tcp6)"
}
timed() { local a b; a=$(date +%s.%N); cat "$1" > /dev/null; b=$(date +%s.%N); echo "cat $1: $(awk -v a="$a" -v b="$b" 'BEGIN{printf "%.3f", b-a}') s"; }
deflate() { asother touch "$OD/stop-inflate"; for p in $IPIDS; do wait "$p"; done; IPIDS=""; }

echo "== storm: 16 checks back to back for 10 s, fake 50 ms reads"
echo "storm: $(cargo test --lib qa_storm -- --ignored --nocapture 2>&1 | grep '^storm:')"

echo "== cat timing, small table"
timed /proc/net/tcp

inflate 50000 2 1 4
timed /proc/net/tcp
timed /proc/net/tcp6
two_accounts_proc
export QA_TRIALS=30
flood proc "5x tcp, no flood" no 4
flood proc "5x tcp, no flood" no 6
for round in 1 2; do
  flood proc "5x tcp, flood, round $round" yes 4
  flood proc "5x tcp, flood, round $round" yes 6
done
flood real "5x tcp, exact lookup, flood" yes 6

echo "== also fill tcp6 (both tables about 5x)"
inflate 50000 2 5 6
timed /proc/net/tcp6
flood proc "5x tcp + 5x tcp6, flood" yes 6
flood proc "5x tcp + 5x tcp6, flood" yes 4
deflate

echo "== split: about 100k rows across both tables"
inflate 50000 1 1 4
inflate 50000 1 5 6
flood proc "50k tcp + 50k tcp6, flood" yes 6
flood proc "50k tcp + 50k tcp6, flood" yes 4
deflate
unset QA_TRIALS

exit $fail
