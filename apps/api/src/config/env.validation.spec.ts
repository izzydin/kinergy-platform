import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../platform/persistence/prisma/prisma.service';
import { validateEnv } from './env.validation';

describe('Environment Variable Validation', () => {
  it('should validate and parse valid development environment variables', () => {
    const rawEnv = {
      NODE_ENV: 'development',
      PORT: '3000',
      API_PREFIX: 'api/v1',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/kinergy_db',
      CORS_ORIGINS: 'http://localhost:4200',
      SWAGGER_ENABLED: 'true',
    };

    const env = validateEnv(rawEnv);
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(3000);
    expect(env.API_PREFIX).toBe('api/v1');
    expect(env.DATABASE_URL).toBe('postgresql://postgres:postgres@localhost:5432/kinergy_db');
    expect(env.SWAGGER_ENABLED).toBe(true);
  });

  it('should validate test environment configuration', () => {
    const rawEnv = {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/kinergy_test_db',
    };

    const env = validateEnv(rawEnv);
    expect(env.NODE_ENV).toBe('test');
    expect(env.PORT).toBe(3000);
  });

  it('should validate production environment configuration with valid JWT secrets and origins', () => {
    const rawEnv = {
      NODE_ENV: 'production',
      PORT: '8080',
      DATABASE_URL:
        'postgresql://kinergy_app:secret@prod-db.internal:5432/kinergy_prod?sslmode=require',
      CORS_ORIGINS: 'https://app.kinergy.com,https://admin.kinergy.com',
      SWAGGER_ENABLED: 'false',
      JWT_ACCESS_SECRET: 'production-access-secret-at-least-32-chars-long!',
      JWT_REFRESH_SECRET: 'production-refresh-secret-at-least-32-chars-long!',
    };

    const env = validateEnv(rawEnv);
    expect(env.NODE_ENV).toBe('production');
    expect(env.PORT).toBe(8080);
    expect(env.SWAGGER_ENABLED).toBe(false);
    expect(env.RECURRENCE_API_ENABLED).toBe(false);
    expect(env.JWT_ACCESS_SECRET).toBe('production-access-secret-at-least-32-chars-long!');
    expect(env.JWT_REFRESH_SECRET).toBe('production-refresh-secret-at-least-32-chars-long!');
    expect(env.CORS_ORIGINS).toBe('https://app.kinergy.com,https://admin.kinergy.com');
  });

  it('should throw an error in production environment if CORS_ORIGINS contains wildcard "*"', () => {
    const rawEnv = {
      NODE_ENV: 'production',
      DATABASE_URL:
        'postgresql://kinergy_app:secret@prod-db.internal:5432/kinergy_prod?sslmode=require',
      CORS_ORIGINS: '*',
      JWT_ACCESS_SECRET: 'production-access-secret-at-least-32-chars-long!',
      JWT_REFRESH_SECRET: 'production-refresh-secret-at-least-32-chars-long!',
    };

    expect(() => validateEnv(rawEnv)).toThrow(/Wildcard CORS_ORIGINS/);
  });

  it('should throw an error in production environment if JWT_ACCESS_SECRET is missing', () => {
    const rawEnv = {
      NODE_ENV: 'production',
      DATABASE_URL:
        'postgresql://kinergy_app:secret@prod-db.internal:5432/kinergy_prod?sslmode=require',
      JWT_REFRESH_SECRET: 'production-refresh-secret-at-least-32-chars-long!',
    };

    expect(() => validateEnv(rawEnv)).toThrow(
      'JWT_ACCESS_SECRET is required in production environment',
    );
  });

  it('should throw an error in production environment if JWT_REFRESH_SECRET is missing', () => {
    const rawEnv = {
      NODE_ENV: 'production',
      DATABASE_URL:
        'postgresql://kinergy_app:secret@prod-db.internal:5432/kinergy_prod?sslmode=require',
      JWT_ACCESS_SECRET: 'production-access-secret-at-least-32-chars-long!',
    };

    expect(() => validateEnv(rawEnv)).toThrow(
      'JWT_REFRESH_SECRET is required in production environment',
    );
  });

  it('should throw an error if NODE_ENV is invalid', () => {
    const rawEnv = {
      NODE_ENV: 'invalid-env',
    };

    expect(() => validateEnv(rawEnv)).toThrow('Invalid environment configuration');
  });

  it('should throw an error if PORT is out of valid range', () => {
    const rawEnv = {
      PORT: '99',
    };

    expect(() => validateEnv(rawEnv)).toThrow('Invalid environment configuration');
  });

  it('should throw an error in production environment if DATABASE_URL points to localhost', () => {
    const rawEnv = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/kinergy_prod',
      CORS_ORIGINS: 'https://app.kinergy.com',
      JWT_ACCESS_SECRET: 'production-access-secret-at-least-32-chars-long!',
      JWT_REFRESH_SECRET: 'production-refresh-secret-at-least-32-chars-long!',
    };

    expect(() => validateEnv(rawEnv)).toThrow(/DATABASE_URL must be explicitly configured/);
  });

  it('should throw an error in production environment if DATABASE_URL points to 127.0.0.1', () => {
    const rawEnv = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/kinergy_prod',
      CORS_ORIGINS: 'https://app.kinergy.com',
      JWT_ACCESS_SECRET: 'production-access-secret-at-least-32-chars-long!',
      JWT_REFRESH_SECRET: 'production-refresh-secret-at-least-32-chars-long!',
    };

    expect(() => validateEnv(rawEnv)).toThrow(/DATABASE_URL must be explicitly configured/);
  });

  it('should default RECURRENCE_API_ENABLED to false, accept true/false, and reject malformed values', () => {
    const base = {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/kinergy_test_db',
    };

    expect(validateEnv(base).RECURRENCE_API_ENABLED).toBe(false);
    expect(validateEnv({ ...base, RECURRENCE_API_ENABLED: 'false' }).RECURRENCE_API_ENABLED).toBe(
      false,
    );
    expect(validateEnv({ ...base, RECURRENCE_API_ENABLED: 'true' }).RECURRENCE_API_ENABLED).toBe(
      true,
    );
    for (const invalid of ['yes', '1', 'enabled', '']) {
      expect(() => validateEnv({ ...base, RECURRENCE_API_ENABLED: invalid })).toThrow(
        'Invalid environment configuration',
      );
    }
  });

  describe('PRO-05B.4.8.2.2 Production DB Identity Allowlist & Unconditional TLS', () => {
    const prodBase = {
      NODE_ENV: 'production',
      DATABASE_URL:
        'postgresql://kinergy_app:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=require',
      CORS_ORIGINS: 'https://app.kinergy.com',
      JWT_ACCESS_SECRET: 'production-access-secret-at-least-32-chars-long!',
      JWT_REFRESH_SECRET: 'production-refresh-secret-at-least-32-chars-long!',
    };

    it('accepts only exact decoded kinergy_app and rejects alternate casing, whitespace, double/malformed encoding, and all other identities', () => {
      for (const allowedUser of ['kinergy_app', 'kinergy%5Fapp']) {
        const parsed = validateEnv({
          ...prodBase,
          DATABASE_URL: `postgresql://${allowedUser}:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=require`,
        });
        expect(parsed.NODE_ENV).toBe('production');
      }

      for (const rejectedUser of [
        'KINERGY_APP',
        'Kinergy_App',
        'kinergy_app%20',
        '%20kinergy_app',
        'kinergy_app ',
        ' kinergy_app',
        'kinergy%255Fapp',
        'kinergy_migrator',
        'kinergy%5Fmigrator',
        'kinergy_prod_user',
        'kinergy_staging_admin',
        'postgres',
        'rdsadmin',
        'kinergy_test',
        'unknown_role',
      ]) {
        expect(() =>
          validateEnv({
            ...prodBase,
            DATABASE_URL: `postgresql://${rejectedUser}:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=require`,
          }),
        ).toThrow(/restricted kinergy_app runtime identity/);
      }

      expect(() =>
        validateEnv({
          ...prodBase,
          DATABASE_URL:
            'postgresql://kinergy%ZZapp:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=require',
        }),
      ).toThrow(/malformed percent-encoded database username/);

      expect(() =>
        validateEnv({
          ...prodBase,
          DATABASE_URL: 'postgresql://prod-db.internal:5432/kinergy_prod?sslmode=require',
        }),
      ).toThrow(/restricted kinergy_app runtime database username/);

      expect(() =>
        validateEnv({
          ...prodBase,
          DATABASE_URL: 'not-a-valid-url',
        }),
      ).toThrow(/DATABASE_URL must be explicitly configured/);

      expect(() =>
        validateEnv({
          ...prodBase,
          DATABASE_URL:
            'postgresql://kinergy_app:kinergy_app_prod_secret@prod-db.internal:5432/kinergy_prod?sslmode=require',
        }),
      ).toThrow(/DATABASE_URL must be explicitly configured/);
    });

    it('always enforces secure TLS in production without any local exemption', () => {
      for (const invalidSsl of ['yes', '1', '']) {
        expect(() => validateEnv({ ...prodBase, DATABASE_SSL: invalidSsl })).toThrow(
          'Invalid environment configuration',
        );
      }

      for (const secureMode of ['require', 'verify-ca', 'verify-full']) {
        const parsed = validateEnv({
          ...prodBase,
          DATABASE_URL: `postgresql://kinergy_app:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=${secureMode}`,
        });
        expect(parsed.NODE_ENV).toBe('production');
      }

      for (const insecureUrl of [
        'postgresql://kinergy_app:StrongProdPass99!@prod-db.internal:5432/kinergy_prod',
        'postgresql://kinergy_app:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=disable',
        'postgresql://kinergy_app:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=allow',
        'postgresql://kinergy_app:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=prefer',
      ]) {
        expect(() => validateEnv({ ...prodBase, DATABASE_URL: insecureUrl })).toThrow(
          /sslmode=require/,
        );
      }

      // Even host "postgres" with DATABASE_SSL=false cannot bypass TLS in production
      expect(() =>
        validateEnv({
          ...prodBase,
          DATABASE_URL: 'postgresql://kinergy_app:LocalVerifyPass99!@postgres:5432/kinergy_prod',
          DATABASE_SSL: 'false',
        }),
      ).toThrow(/DATABASE_SSL cannot be disabled/);
    });

    it('enforces TLS at PrismaService initialization unconditionally in production', () => {
      const origEnv = { ...process.env };
      try {
        process.env.NODE_ENV = 'production';
        process.env.DATABASE_URL =
          'postgresql://kinergy_app:StrongProdPass99!@prod-db.internal:5432/kinergy_prod';
        delete process.env.DATABASE_SSL;

        expect(() => new PrismaService()).toThrow(/refused to initialize without TLS/);

        process.env.DATABASE_SSL = 'false';
        expect(() => new PrismaService()).toThrow(/DATABASE_SSL cannot be disabled/);

        process.env.DATABASE_SSL = 'true';
        process.env.DATABASE_URL =
          'postgresql://kinergy_app:StrongProdPass99!@prod-db.internal:5432/kinergy_prod?sslmode=require';
        const svc = new PrismaService();
        expect(svc).toBeDefined();
        expect(svc.constructor.name).toBe('PrismaService');
        expect(typeof svc.getClient).toBe('function');
      } finally {
        process.env = origEnv;
      }
    });

    it('verifies Compose templates, local TLS override, and SQL role initialization preflight', () => {
      const rootDir = path.resolve(__dirname, '../../../..');
      const prodCompose = fs.readFileSync(
        path.join(rootDir, 'docker-compose.production.yml'),
        'utf8',
      );
      const prodLocalCompose = fs.readFileSync(
        path.join(rootDir, 'docker-compose.production.local.yml'),
        'utf8',
      );
      const stagingCompose = fs.readFileSync(
        path.join(rootDir, 'docker-compose.staging.yml'),
        'utf8',
      );
      expect(prodCompose).toContain('RECURRENCE_API_ENABLED: ${RECURRENCE_API_ENABLED:-false}');
      expect(stagingCompose).toContain('RECURRENCE_API_ENABLED: ${RECURRENCE_API_ENABLED:-false}');

      expect(prodLocalCompose).toContain('ssl=on');
      expect(prodLocalCompose).toContain('sslmode=require');
      expect(prodLocalCompose).toContain("DATABASE_SSL: 'true'");
      expect(prodLocalCompose).not.toContain('LOCAL_PRODUCTION_DB_TLS_EXEMPT');

      for (const sqlFile of [
        'infrastructure/docker/init-prod-roles.sql',
        'infrastructure/docker/init-staging-roles.sql',
      ]) {
        const sql = fs.readFileSync(path.join(rootDir, sqlFile), 'utf8');
        expect(sql).toContain('\\if :{?');
        expect(sql).toContain('\\quit 1');
        expect(sql).toContain('length(trim(');
        expect(sql).toContain("EXECUTE format('CREATE ROLE");
        expect(sql).toContain('%L');
      }

      expect(() =>
        execFileSync('docker', ['compose', '-f', 'docker-compose.production.yml', 'config', '-q'], {
          cwd: rootDir,
          env: { PATH: process.env.PATH },
          stdio: 'pipe',
        }),
      ).toThrow();
    });

    it('preserves high-entropy RFC 3986 unreserved APP_DB_PASSWORD across Compose URL interpolation and validateEnv', () => {
      const urlSafePassword = 'Ver1fy_App-Pass~2026.AbCdEfGhIjKl';
      expect(urlSafePassword).toMatch(/^[A-Za-z0-9._~-]{32,}$/);

      const interpolatedUrl = `postgresql://kinergy_app:${urlSafePassword}@postgres:5432/kinergy_prod?schema=public&sslmode=require&connection_limit=10&pool_timeout=20`;
      const parsed = validateEnv({
        ...prodBase,
        DATABASE_URL: interpolatedUrl,
        DATABASE_SSL: 'true',
        RECURRENCE_API_ENABLED: 'false',
        AI_ENABLED: 'false',
      });
      expect(parsed.NODE_ENV).toBe('production');
      expect(parsed.RECURRENCE_API_ENABLED).toBe(false);
      expect(parsed.AI_ENABLED).toBe(false);

      const u = new URL(interpolatedUrl);
      expect(decodeURIComponent(u.username)).toBe('kinergy_app');
      expect(decodeURIComponent(u.password)).toBe(urlSafePassword);

      const rootDir = path.resolve(__dirname, '../../../..');
      const verifyCompose = fs.readFileSync(
        path.join(rootDir, 'docker-compose.production.verify.yml'),
        'utf8',
      );
      expect(verifyCompose).toContain('127.0.0.1:8080:8080');
      expect(verifyCompose).toContain('kinergy_verify_pro05b_postgres_data');
    });
  });
});
