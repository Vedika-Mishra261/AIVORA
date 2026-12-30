-- One-time database setup. Run as the postgres superuser:
--   psql -U postgres -h localhost -f setup.sql
-- Creates a dedicated application role + the multi_ai database.
-- Tables are created automatically by the server on startup (schema.sql).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'multi_ai_app') THEN
    CREATE ROLE multi_ai_app LOGIN PASSWORD 'multi_ai_local_pw';
  END IF;
END
$$;

SELECT 'CREATE DATABASE multi_ai OWNER multi_ai_app'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'multi_ai')\gexec

GRANT ALL PRIVILEGES ON DATABASE multi_ai TO multi_ai_app;
