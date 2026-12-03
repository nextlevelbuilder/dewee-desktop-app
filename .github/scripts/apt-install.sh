#!/usr/bin/env bash
# Installs Ubuntu packages for CI so that a slow or dead package mirror fails fast instead
# of using up the whole job's time limit.
#
#   .github/scripts/apt-install.sh <package>...
#
# - apt retries each failed download (Acquire::Retries) and gives up on a connection that
#   stops answering (Acquire::http::Timeout).
# - A mirror that still answers but crawls is not caught by those options, so each attempt
#   (update + install together) has one deadline, APT_ATTEMPT_MINUTES (default 7). Within
#   it, `apt-get update` alone gets at most 2 minutes, and install gets what is left. Normal
#   installs take 1.5-4 minutes.
# - A timed-out or failed attempt is retried once, without the mirror apt preferred (on
#   GitHub's Ubuntu images apt reads a list of mirrors and only moves on when one errors,
#   not when it crawls).
# - Every failure ends with an ::error:: line, including failures of this script's own
#   steps.
#
# Worst case with the defaults, which the callers' 20-minute step limit must exceed:
#   attempt 1          7 min + 30 s for timeout(1) to kill apt after its TERM
#   dpkg --configure   2 min + 10 s
#   attempt 2          7 min + 30 s
#   total              17 min 10 s
set -euo pipefail

reported=0
# set -e can stop the script anywhere (a failed tee or awk, a bad argument); say so in the
# job's annotations rather than ending silently.
trap 'status=$?; if [ "$status" -ne 0 ] && [ "$reported" -eq 0 ]; then echo "::error::apt-install.sh stopped with exit status $status before the packages were installed"; fi' EXIT

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <package>..." >&2
  exit 2
fi

minutes="${APT_ATTEMPT_MINUTES:-7}"
# A limit of 0 would mean no limit to timeout(1), so it is refused too.
case "$minutes" in
  '' | *[!0-9]* | 0*)
    echo "APT_ATTEMPT_MINUTES must be a whole number of minutes from 1, got '$minutes'" >&2
    exit 2
    ;;
esac
attempt_seconds=$((minutes * 60))
update_seconds=120
if [ "$update_seconds" -gt "$attempt_seconds" ]; then
  update_seconds=$attempt_seconds
fi

options=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30)

# Drops the mirror apt prefers from the runner's mirror list (APT_MIRROR_LIST overrides its
# path), when another one remains.
# Lines are "<url>[<tab>priority:<n>]"; apt tries the lowest priority number first, then
# file order.
skip_preferred_mirror() {
  local list="${APT_MIRROR_LIST:-/etc/apt/apt-mirrors.txt}" ordered
  [ -f "$list" ] || return 0
  ordered=$(awk 'NF { p = 0; if (match($0, /priority:[0-9]+/)) p = substr($0, RSTART + 9, RLENGTH - 9); printf "%d\t%d\t%s\n", p, NR, $0 }' "$list" |
    sort -n -k1,1 -k2,2 | cut -f3-)
  if [ "$(printf '%s\n' "$ordered" | grep -c .)" -lt 2 ]; then
    return 0
  fi
  printf '%s\n' "$ordered" | tail -n +2 | sudo tee "$list" >/dev/null
  echo "Retrying without the mirror $(printf '%s\n' "$ordered" | head -n 1 | cut -f1)"
}

# One attempt: update, then install, under one deadline. Returns 124 or 137 when a limit
# runs out; `limit` then names that limit.
limit=""
attempt() {
  local started=$SECONDS left
  limit="apt-get update ran out of its $((update_seconds / 60))-minute limit"
  sudo timeout --kill-after=30s "${update_seconds}s" apt-get "${options[@]}" update || return
  limit="the attempt ran out of its ${minutes}-minute limit"
  left=$((attempt_seconds - (SECONDS - started)))
  if [ "$left" -le 0 ]; then
    return 124
  fi
  sudo timeout --kill-after=30s "${left}s" apt-get "${options[@]}" install -y "$@"
}

for n in 1 2; do
  if [ "$n" -gt 1 ]; then
    # A limit reached while dpkg was unpacking can leave packages half configured.
    sudo timeout --kill-after=10s 2m dpkg --configure -a || true
    skip_preferred_mirror
  fi
  status=0
  attempt "$@" || status=$?
  if [ "$status" -eq 0 ]; then
    exit 0
  fi
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    echo "::warning::apt attempt $n of 2: $limit (slow package mirror)"
  else
    echo "::warning::apt attempt $n of 2 failed with exit status $status"
  fi
done
reported=1
echo "::error::apt could not install the packages in 2 attempts"
exit 1
