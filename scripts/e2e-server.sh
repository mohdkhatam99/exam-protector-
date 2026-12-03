#!/usr/bin/env bash
# Fresh local database + dev server for the end-to-end tests.
set -euo pipefail
DIR=.wrangler/e2e
rm -rf "$DIR"
npx wrangler d1 migrations apply exam-protector --local --persist-to "$DIR" >/dev/null
npx wrangler d1 execute exam-protector --local --persist-to "$DIR" --file scripts/seed.sql >/dev/null
exec npx wrangler dev --port 8788 --persist-to "$DIR" --var ADMIN_PASSWORD:admin
