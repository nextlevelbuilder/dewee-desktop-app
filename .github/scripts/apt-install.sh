#!/usr/bin/env bash
# Installs Ubuntu packages for CI so that a slow or dead package mirror fails fast instead
# of using up the whole job's time limit.
#
#   .github/scripts/apt-install.sh <package>...
#
# - apt retries each failed download (Acquire::Retries) and gives up on a connection that
#   stops answering (Acquire::http::Timeout).
# - A mirror that still answers but crawls is not caught by those options, so each attempt
#   (update + install) is limited to APT_ATTEMPT_MINUTES (default 8). Normal installs take
#   1-2 minutes.
# - A timed-out or failed attempt is retried once, without the mirror apt preferred (on
#   GitHub's Ubuntu images apt reads a list of mirrors and only moves on when one errors,
#   not when it crawls). Archives already downloaded stay in the archive directory, so the
#   retry continues where the first attempt stopped.
# - With APT_ARCHIVES set, downloaded .deb files are kept in that directory (owned by the
#   runner user), so a workflow can cache them between runs.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <package>..." >&2
  exit 2
fi

minutes="${APT_ATTEMPT_MINUTES:-8}"
# A limit of 0 would mean no limit to timeout(1), so it is refused too.
case "$minutes" in
  '' | *[!0-9]* | 0*)
    echo "APT_ATTEMPT_MINUTES must be a whole number of minutes from 1, got '$minutes'" >&2
    exit 2
    ;;
esac

options=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30)
if [ -n "${APT_ARCHIVES:-}" ]; then
  mkdir -p "$APT_ARCHIVES/partial"
  options+=(-o "Dir::Cache::Archives=$APT_ARCHIVES")
fi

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
  echo "Retrying without the mirror $(printf '%s\n' "$ordered" | head -n 1 | cut -f1)"
  printf '%s\n' "$ordered" | tail -n +2 | sudo tee "$list" >/dev/null
}

attempt() {
  sudo timeout --kill-after=30s "${minutes}m" apt-get "${options[@]}" update &&
    sudo timeout --kill-after=30s "${minutes}m" apt-get "${options[@]}" install -y "$@"
}

for n in 1 2; do
  if [ "$n" -gt 1 ]; then
    # A limit reached while dpkg was unpacking can leave packages half configured.
    sudo timeout 5m dpkg --configure -a || true
    skip_preferred_mirror
  fi
  status=0
  attempt "$@" || status=$?
  if [ "$status" -eq 0 ]; then
    if [ -n "${APT_ARCHIVES:-}" ]; then
      # Drop versions the mirror no longer offers, so a cache of this directory does not grow.
      sudo apt-get "${options[@]}" autoclean
      # Downloads run as root; give the files back to the runner user so the cache can read them.
      sudo chown -R "$(id -u):$(id -g)" "$APT_ARCHIVES"
    fi
    exit 0
  fi
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    echo "::warning::apt attempt $n of 2 ran out of its ${minutes}-minute limit (slow package mirror)"
  else
    echo "::warning::apt attempt $n of 2 failed with exit status $status"
  fi
done
echo "::error::apt could not install the packages in 2 attempts"
exit 1
