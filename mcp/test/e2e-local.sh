#!/usr/bin/env bash
# Starts a throwaway Postgres 17 + PostgREST with every migration and the 2026-12-06
# import applied, runs test/e2e.test.mjs against it, then stops both containers.
# Needs Docker. Run from mcp/: bash test/e2e-local.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=..
SECRET=local-test-secret-local-test-secret-123
NET=invtest-net

cleanup() { docker stop invtest-rest invtest-pg >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

docker network create "$NET" >/dev/null
docker run -d --rm --name invtest-pg --network "$NET" -e POSTGRES_PASSWORD=pw postgres:17 >/dev/null
until docker exec invtest-pg pg_isready -q -U postgres 2>/dev/null; do sleep 1; done
sleep 1
psql_file() { docker exec -i invtest-pg psql -v ON_ERROR_STOP=1 -q -U postgres < "$1"; }
psql_file test/fixtures/supabase-stubs.sql
for f in "$ROOT"/supabase/migrations/2026101*.sql "$ROOT"/supabase/migrations/2026102*.sql; do psql_file "$f"; done
echo "insert into households (name) values ('Test home');" | docker exec -i invtest-pg psql -q -U postgres
psql_file "$ROOT"/supabase/migrations/20261206000000_inventory.sql
psql_file "$ROOT"/supabase/manual/inventory-import-2026-12-06.sql >/dev/null
psql_file "$ROOT"/supabase/migrations/20261207000000_inventory_api.sql
psql_file "$ROOT"/supabase/migrations/20261208000000_inventory_connector.sql
echo "grant all on all tables in schema public to service_role; grant all on all sequences in schema public to service_role;" \
  | docker exec -i invtest-pg psql -q -U postgres

docker run -d --rm --name invtest-rest --network "$NET" -p 3901:3000 \
  -e PGRST_DB_URI=postgres://authenticator:pw@invtest-pg:5432/postgres \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET="$SECRET" \
  postgrest/postgrest >/dev/null
until curl -sf localhost:3901/ >/dev/null; do sleep 1; done

E2E_POSTGREST=http://127.0.0.1:3901 E2E_JWT_SECRET="$SECRET" node --test test/e2e.test.mjs
