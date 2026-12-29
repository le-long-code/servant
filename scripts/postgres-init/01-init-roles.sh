#!/bin/sh
set -eu

# Idempotent 3-tier least-privilege role & benchmark schema setup for SERVANT.
# Expects PG_RO_PASSWORD, PG_RW_PASSWORD, and PG_ADMIN_PASSWORD from environment.
: "${PG_RO_PASSWORD:?PG_RO_PASSWORD is required}"
: "${PG_RW_PASSWORD:?PG_RW_PASSWORD is required}"
: "${PG_ADMIN_PASSWORD:?PG_ADMIN_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  -v db_name="$POSTGRES_DB" \
  -v ro_pass="$PG_RO_PASSWORD" \
  -v rw_pass="$PG_RW_PASSWORD" \
  -v admin_pass="$PG_ADMIN_PASSWORD" <<'EOSQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servant_ro') THEN
    CREATE ROLE servant_ro LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servant_rw') THEN
    CREATE ROLE servant_rw LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servant_admin') THEN
    CREATE ROLE servant_admin LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION;
  END IF;
END
$$;

ALTER ROLE servant_ro WITH PASSWORD :'ro_pass';
ALTER ROLE servant_rw WITH PASSWORD :'rw_pass';
ALTER ROLE servant_admin WITH PASSWORD :'admin_pass';

ALTER ROLE servant_ro SET statement_timeout = '2000ms';
ALTER ROLE servant_rw SET statement_timeout = '2000ms';
ALTER ROLE servant_admin SET statement_timeout = '5000ms';

CREATE SCHEMA IF NOT EXISTS bench AUTHORIZATION servant_rw;

CREATE TABLE IF NOT EXISTS bench.items (
  id BIGSERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  counter INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT CONNECT ON DATABASE :"db_name" TO servant_ro, servant_rw, servant_admin;
GRANT USAGE ON SCHEMA public, bench TO servant_ro, servant_rw, servant_admin;
GRANT SELECT ON ALL TABLES IN SCHEMA public, bench TO servant_ro;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, bench TO servant_rw;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, bench TO servant_rw;
GRANT CREATE ON SCHEMA public, bench TO servant_rw;

ALTER DEFAULT PRIVILEGES IN SCHEMA public, bench GRANT SELECT ON TABLES TO servant_ro;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, bench GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO servant_rw;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, bench GRANT USAGE, SELECT ON SEQUENCES TO servant_rw;

-- Deterministic baseline rows for reproducible cross-language benchmarks
INSERT INTO bench.items (slug, title, payload, counter)
SELECT
  'item-' || g,
  'Benchmark Item ' || g,
  jsonb_build_object('index', g, 'category', CASE WHEN g % 2 = 0 THEN 'alpha' ELSE 'beta' END),
  g
FROM generate_series(1, 100) AS g
ON CONFLICT (slug) DO NOTHING;
EOSQL
