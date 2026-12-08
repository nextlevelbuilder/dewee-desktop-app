#!/usr/bin/env bash
# Decides how the macOS app is notarized from which APPLE_* variables are non-empty.
# Prints two lines and never prints a value:
#   mode=api|apple-id|none
#   missing=<space-separated names still needed for the nearest complete mode>
#
# Every mode needs the Developer ID Application certificate:
#   APPLE_CERTIFICATE (base64 .p12), APPLE_CERTIFICATE_PASSWORD, APPLE_SIGNING_IDENTITY
# Notarization then uses one of:
#   api       App Store Connect API key (preferred): APPLE_API_KEY, APPLE_API_ISSUER,
#             APPLE_API_KEY_P8_BASE64 (base64 of the AuthKey_<id>.p8 file)
#   apple-id  Apple ID with an app-specific password: APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID
# The API key wins when both sets are complete.
set -uo pipefail

CERT="APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY"
API="APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_P8_BASE64"
APPLE_ID_SET="APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID"

missing_of() {
  local out="" v
  for v in "$@"; do
    [ -n "${!v:-}" ] || out="$out $v"
  done
  echo "${out# }"
}

# shellcheck disable=SC2086
cert_missing=$(missing_of $CERT)
# shellcheck disable=SC2086
api_missing=$(missing_of $API)
# shellcheck disable=SC2086
id_missing=$(missing_of $APPLE_ID_SET)

if [ -z "$cert_missing" ] && [ -z "$api_missing" ]; then
  echo "mode=api"; echo "missing="
elif [ -z "$cert_missing" ] && [ -z "$id_missing" ]; then
  echo "mode=apple-id"; echo "missing="
else
  # Report the API key path as the one to finish, unless Apple ID values were started.
  notary_missing="$api_missing"
  if [ -n "${APPLE_ID:-}${APPLE_PASSWORD:-}" ] && [ -z "${APPLE_API_KEY:-}${APPLE_API_ISSUER:-}${APPLE_API_KEY_P8_BASE64:-}" ]; then
    notary_missing="$id_missing"
  fi
  echo "mode=none"
  echo "missing=$(echo "$cert_missing $notary_missing" | xargs)"
fi
