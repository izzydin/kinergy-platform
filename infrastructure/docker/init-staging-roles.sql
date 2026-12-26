-- ==============================================================================
-- Kinergy Platform - Staging PostgreSQL Database Initialization & Least-Privilege RBAC
-- File: infrastructure/docker/init-staging-roles.sql
-- ==============================================================================

-- 1. Enable Required Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "vector";

-- 2. Define Least-Privilege Database Roles
-- Passwords MUST be injected via STAGING_MIGRATOR_DB_PASSWORD, STAGING_APP_DB_PASSWORD, and STAGING_TEST_DB_PASSWORD.
\getenv staging_migrator_password STAGING_MIGRATOR_DB_PASSWORD
\if :{?staging_migrator_password}
\else
  \echo 'ERROR: STAGING_MIGRATOR_DB_PASSWORD environment variable is required.'
  \quit 1
\endif
\getenv staging_app_password STAGING_APP_DB_PASSWORD
\if :{?staging_app_password}
\else
  \echo 'ERROR: STAGING_APP_DB_PASSWORD environment variable is required.'
  \quit 1
\endif
\getenv staging_test_password STAGING_TEST_DB_PASSWORD
\if :{?staging_test_password}
\else
  \echo 'ERROR: STAGING_TEST_DB_PASSWORD environment variable is required.'
  \quit 1
\endif
SELECT set_config('kinergy.staging_migrator_password', :'staging_migrator_password', false);
SELECT set_config('kinergy.staging_app_password', :'staging_app_password', false);
SELECT set_config('kinergy.staging_test_password', :'staging_test_password', false);

-- Migration Execution Identity (DDL + DML)
-- Used exclusively during CI/CD pre-deployment step: 'pnpm prisma:migrate:deploy'
DO $$
DECLARE
  migrator_pwd text := current_setting('kinergy.staging_migrator_password', true);
BEGIN
  IF migrator_pwd IS NULL OR length(trim(migrator_pwd)) = 0 THEN
    RAISE EXCEPTION 'STAGING_MIGRATOR_DB_PASSWORD must be provided to initialize kinergy_migrator.';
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
  app_pwd text := current_setting('kinergy.staging_app_password', true);
BEGIN
  IF app_pwd IS NULL OR length(trim(app_pwd)) = 0 THEN
    RAISE EXCEPTION 'STAGING_APP_DB_PASSWORD must be provided to initialize kinergy_app.';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'kinergy_app') THEN
    -- CREATE ROLE kinergy_app
    EXECUTE format('CREATE ROLE kinergy_app WITH LOGIN PASSWORD %L', app_pwd);
  END IF;
END
$$;

-- Test Execution Identity (DML + TRUNCATE for isolated integration test resets)
DO $$
DECLARE
  test_pwd text := current_setting('kinergy.staging_test_password', true);
BEGIN
  IF test_pwd IS NULL OR length(trim(test_pwd)) = 0 THEN
    RAISE EXCEPTION 'STAGING_TEST_DB_PASSWORD must be provided to initialize kinergy_test.';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'kinergy_test') THEN
    -- CREATE ROLE kinergy_test
    EXECUTE format('CREATE ROLE kinergy_test WITH LOGIN PASSWORD %L', test_pwd);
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

-- Also ensure tables created by admin automatically grant DML to kinergy_app
ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_staging_admin IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO kinergy_app;
ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_staging_admin IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO kinergy_app;

-- Explicitly revoke DDL privileges from kinergy_app (Defense-in-depth)
REVOKE CREATE ON SCHEMA public FROM kinergy_app;

-- Test Runner Permissions: DML + TRUNCATE
GRANT USAGE ON SCHEMA public TO kinergy_test;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO kinergy_test;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO kinergy_test;
ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLES TO kinergy_test;
ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO kinergy_test;
ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_staging_admin IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLES TO kinergy_test;
ALTER DEFAULT PRIVILEGES FOR ROLE kinergy_staging_admin IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO kinergy_test;
REVOKE CREATE ON SCHEMA public FROM kinergy_test;

