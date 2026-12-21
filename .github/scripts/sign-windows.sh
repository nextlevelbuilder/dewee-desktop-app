#!/usr/bin/env bash
# Authenticode-sign one Windows file with SSL.com eSigner (CodeSignTool), then verify it.
#
# Called by Tauri's bundle.windows.signCommand (tauri.windows-signing.conf.json), through Git
# Bash by full path because a bare `bash` resolves to the WSL launcher on the runner, for the
# app executable, the sidecars and the NSIS installer. Runs in Git Bash on the Windows
# runner. Used only for the public-beta and stable channels: eSigner signatures are a
# yearly quota shared with other products, so dev betas stay unsigned.
#
# Needs: SSL_ESIGNER_USERNAME, SSL_ESIGNER_PASSWORD, SSL_ESIGNER_TOTP_SECRET,
# SSL_ESIGNER_CREDENTIAL_ID (secrets) and Java on PATH. No value is printed.
set -euo pipefail

fail() { echo "::error::sign-windows: $*" >&2; exit 1; }
info() { echo "sign-windows: $*"; }

# Git Bash paths: RUNNER_TEMP arrives as D:\a\_temp, and a backslash path makes
# sha256sum escape its output. Windows programs (Java, PowerShell) get cygpath -w paths.
tmp_root="${RUNNER_TEMP:-/tmp}"
command -v cygpath >/dev/null 2>&1 && tmp_root="$(cygpath -u "$tmp_root")"
winpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else echo "$1"; fi; }

target="${1:-}"
[[ -n "$target" && -f "$target" ]] || fail "no file to sign: '${target}'"
for v in SSL_ESIGNER_USERNAME SSL_ESIGNER_PASSWORD SSL_ESIGNER_TOTP_SECRET SSL_ESIGNER_CREDENTIAL_ID; do
  [[ -n "${!v:-}" ]] || fail "$v is not set"
done
command -v java >/dev/null 2>&1 || fail "java is required by CodeSignTool"

# Unpack a zip without assuming unzip: the hosted Windows image's Git Bash no longer ships
# it. Windows' own tar.exe (bsdtar) reads zip archives; Python is the last resort.
extract_zip() {
  local zip="$1" dest="$2" wintar="" py=""
  if [[ -n "${SYSTEMROOT:-}" ]] && command -v cygpath >/dev/null 2>&1; then
    wintar="$(cygpath -u "$SYSTEMROOT")/System32/tar.exe"
  fi
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$zip" -d "$dest"
  elif [[ -n "$wintar" && -x "$wintar" ]]; then
    "$wintar" -xf "$(cygpath -w "$zip")" -C "$(cygpath -w "$dest")"
  # `python` first: on Windows `python3` can be the broken Microsoft Store alias.
  elif py="$(command -v python || command -v python3)"; then
    "$py" -m zipfile -e "$zip" "$dest"
  else
    fail "no zip extractor found (unzip, Windows tar.exe or Python)"
  fi
}

# ---- CodeSignTool pin ------------------------------------------------------
# The same pin as bestagentkits/agentkit tools/release/sign-windows.sh. The friendly URL
# serves the current release; a rebuilt archive fails closed on the SHA256 and prints the
# observed hash so a reviewer can move version and hash together.
readonly CODESIGNTOOL_VERSION="v1.3.3"
readonly CODESIGNTOOL_URL="https://www.ssl.com/download/codesigntool-for-linux-and-macos/"
readonly CODESIGNTOOL_SHA256="ecdb16fb60c9be1145f450924b8b1e615bee08ac45180d5f66b47712a223a6ec"

cache="$tmp_root/codesigntool-${CODESIGNTOOL_VERSION}"
if [[ ! -f "$cache/CodeSignTool.sh" ]]; then
  rm -rf "$cache" && mkdir -p "$cache"
  info "downloading CodeSignTool ${CODESIGNTOOL_VERSION}"
  curl -fsSL --retry 3 -o "$cache.zip" "$CODESIGNTOOL_URL"
  observed="$(sha256sum < "$cache.zip" | awk '{print $1}')"
  [[ "$observed" == "$CODESIGNTOOL_SHA256" ]] \
    || fail "CodeSignTool SHA256 mismatch: expected $CODESIGNTOOL_SHA256, observed $observed"
  extract_zip "$cache.zip" "$cache"
  # The archive may unpack into a nested CodeSignTool-<version>/ directory.
  nested="$(find "$cache" -mindepth 2 -maxdepth 2 -name CodeSignTool.sh -print -quit)"
  [[ -z "$nested" ]] || { mv "$(dirname "$nested")"/* "$cache/"; }
  [[ -f "$cache/CodeSignTool.sh" ]] || fail "CodeSignTool.sh not found in the archive"
  chmod +x "$cache/CodeSignTool.sh"
fi

work="$(mktemp -d "$tmp_root/dewee-sign.XXXXXX")"
trap 'rm -rf "$work"' EXIT
name="$(basename "$target")"
abs_target="$(cd "$(dirname "$target")" && pwd)/$name"

# CodeSignTool can exit 0 without producing a file, and the timestamp server blips;
# retry and require the signed output.
ok=false
for attempt in 1 2 3; do
  info "signing $name (attempt $attempt/3)"
  if ( cd "$cache" && ./CodeSignTool.sh sign \
        -username="$SSL_ESIGNER_USERNAME" \
        -password="$SSL_ESIGNER_PASSWORD" \
        -totp_secret="$SSL_ESIGNER_TOTP_SECRET" \
        -credential_id="$SSL_ESIGNER_CREDENTIAL_ID" \
        -input_file_path="$(winpath "$abs_target")" \
        -output_dir_path="$(winpath "$work")" ) && [[ -f "$work/$name" ]]; then
    ok=true; break
  fi
  [[ "$attempt" -lt 3 ]] && sleep $((attempt * 5))
done
[[ "$ok" == true ]] || fail "CodeSignTool did not sign $name after 3 attempts"

# The signature and its timestamp must verify on Windows itself before the file is used.
status="$(powershell.exe -NoProfile -Command \
  "\$s = Get-AuthenticodeSignature -LiteralPath '$(winpath "$work/$name")'; \"\$(\$s.Status) \$([bool]\$s.TimeStamperCertificate)\"" | tr -d '\r')"
[[ "$status" == "Valid True" ]] || fail "$name did not verify after signing (status: $status)"

mv -f "$work/$name" "$abs_target"
info "signed and verified $name"
