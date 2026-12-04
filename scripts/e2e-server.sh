#!/usr/bin/env bash
# Fresh PostgreSQL database + server for the end-to-end tests.
# Needs a local PostgreSQL; override with E2E_PG_ADMIN_URL / E2E_DATABASE_URL.
set -euo pipefail
ADMIN_URL=${E2E_PG_ADMIN_URL:-postgres://exam:exam@localhost:5432/postgres}
export DATABASE_URL=${E2E_DATABASE_URL:-postgres://exam:exam@localhost:5432/exam_e2e}
psql -q "$ADMIN_URL" -c "DROP DATABASE IF EXISTS exam_e2e WITH (FORCE)" -c "CREATE DATABASE exam_e2e" >/dev/null
npm run -s build >/dev/null
PORT=8788 SEED_DEMO=1 ADMIN_PASSWORD=admin exec node dist/server.cjs
