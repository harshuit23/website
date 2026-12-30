#!/usr/bin/env sh
set -eu

API_BASE_URL="${API_BASE_URL:-https://api.eringlenwellness.ca}"
FRONTEND_ORIGIN="${FRONTEND_ORIGIN:-https://eringlenwellness.ca}"

printf 'Checking health endpoint at %s/health\n' "$API_BASE_URL"
curl --fail --silent --show-error \
  -H "Origin: $FRONTEND_ORIGIN" \
  "$API_BASE_URL/health"
printf '\nChecking demo API origin policy at %s/api/v1/demo\n' "$API_BASE_URL"
curl --fail --silent --show-error \
  -H "Origin: $FRONTEND_ORIGIN" \
  "$API_BASE_URL/api/v1/demo"
printf '\n'

printf 'Checking rejection of an unapproved Origin\n'
status="$(curl --silent --output /dev/null --write-out '%{http_code}' \
  -H 'Origin: https://not-approved.example' \
  "$API_BASE_URL/api/v1/demo")"
if [ "$status" != "403" ]; then
  printf 'Expected HTTP 403 for unapproved Origin; received HTTP %s\n' "$status" >&2
  exit 1
fi
printf 'Unapproved Origin correctly rejected (HTTP 403)\n'
