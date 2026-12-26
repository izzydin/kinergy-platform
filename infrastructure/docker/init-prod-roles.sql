-- ==============================================================================
-- Kinergy Platform - Production PostgreSQL Initialization & Least-Privilege RBAC
-- File: infrastructure/docker/init-prod-roles.sql
-- ==============================================================================

-- 1. Enable Required Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "vector";

-- 2. Define Least-Privilege Database Roles
-- Passwords MUST be injected via MIGRATOR_DB_PASSWORD and APP_DB_PASSWORD.
\getenv migrator_db_password MIGRATOR_DB_PASSWORD
\if :{?migrator_db_password}
\else
  \echo 'ERROR: MIGRATOR_DB_PASSWORD environment variable is required.'
  \quit 1
\endif
\getenv app_db_password APP_DB_PASSWORD
\if :{?app_db_password}
\else
  \echo 'ERROR: APP_DB_PASSWORD environment variable is required.'
  \quit 1
\endif
SELECT set_config('kinergy.migrator_password', :'migrator_db_password', false);
SELECT set_config('kinergy.app_password', :'app_db_password', false);

-- Migration Execution Identity (DDL + DML)
DO $$
DECLARE
  migrator_pwd text := current_setting('kinergy.migrator_password', true);
BEGIN
  IF migrator_pwd IS NULL OR length(trim(migrator_pwd)) = 0 THEN
    RAISE EXCEPTION 'MIGRATOR_DB_PASSWORD must be provided to initialize kinergy_migrator.';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'kinergy_migrator') THEN
    -- CREATE ROLE kinergy_migrator
    EXECUTE format('CREATE ROLE kinergy_migrator WITH LOGIN PASSWORD %L', migrator_pwd);
  END IF;
END
$$;
GRANT kinergy_migrator TO CURRENT_USER;

-- Application Runtime Identity (DML ONLY - Least Privilege)
-- Used exclusively by the NestJS API server runtime. No table create/drop/alter permissions.
DO $$
DECLARE
  app_pwd text := current_setting('kinergy.app_password', true);
BEGIN
  IF app_pwd IS NULL OR length(trim(app_pwd)) = 0 THEN
    RAISE EXCEPTION 'APP_DB_PASSWORD must be provided to initialize kinergy_app.';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'kinergy_app') THEN
    -- CREATE ROLE kinergy_app
    EXECUTE format('CREATE ROLE kinergy_app WITH LOGIN PASSWORD %L', app_pwd);
  END IF;
END
$$;

-- 3. Schema & Table Permissions

-- Migrator Permissions: Full DDL and DML on public schema
GRANT ALL ON SCHEMA public TO kinergy_migrator;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO kinergy_migrator;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO kinergy_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO kinergy_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO kinergy_migrator;

-- Application Runtime Permissions: DML only
GRANT USAGE ON SCHEMA public TO kinergy_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO kinergy_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO kinergy_app;

-- Ensure tables and sequences created by kinergy_migrator automatically grant DML to kinergy_app
ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO kinergy_app;
ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO kinergy_app;

-- Also ensure tables created by CURRENT_USER (DB owner) automatically grant DML to kinergy_app
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO kinergy_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO kinergy_app;

-- Explicitly revoke DDL privileges from kinergy_app (Defense-in-depth)
REVOKE CREATE ON SCHEMA public FROM kinergy_app;
