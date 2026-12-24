import * as fs from 'fs';
import * as path from 'path';

describe('PRO-05B.4.4.1 Recurrence Occurrence Uniqueness Migration (Static SQL & Schema Validation)', () => {
  const migrationsDir = path.resolve(__dirname, '../../../../../../../../prisma/migrations');
  const schemaPath = path.resolve(__dirname, '../../../../../../../../prisma/schema.prisma');
  const migrationDirName = '20261224000002_add_recurrence_occurrence_uniqueness';
  const migrationSqlPath = path.join(migrationsDir, migrationDirName, 'migration.sql');

  it('orders the migration chronologically after the four ownership migrations', () => {
    const dirs = fs
      .readdirSync(migrationsDir)
      .filter((entry) => fs.statSync(path.join(migrationsDir, entry)).isDirectory())
      .sort();

    const idxEnforceSeries = dirs.indexOf(
      '20261224000001_enforce_recurrence_series_ownership_check',
    );
    const idxUniqueness = dirs.indexOf(migrationDirName);

    expect(idxEnforceSeries).toBeGreaterThanOrEqual(0);
    expect(idxUniqueness).toBeGreaterThan(idxEnforceSeries);
    expect(fs.existsSync(migrationSqlPath)).toBe(true);
  });

  it('enforces duplicate-identity and null-occurrence-index preflight checks without modifying rows', () => {
    const sql = fs.readFileSync(migrationSqlPath, 'utf8');

    // Transactional wrapper (non-concurrent DDL)
    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
    expect(sql).not.toMatch(/\bCONCURRENTLY\b/i);

    // Preflight 1: duplicate non-null (series_id, occurrence_index) groups
    expect(sql).toContain('GROUP BY "series_id", "occurrence_index"');
    expect(sql).toContain('HAVING COUNT(*) > 1');
    expect(sql).toContain('v_duplicate_group_count > 0');

    // Preflight 2: series-linked appointments with NULL occurrence_index
    expect(sql).toContain('"series_id" IS NOT NULL');
    expect(sql).toContain('"occurrence_index" IS NULL');
    expect(sql).toContain('v_null_occurrence_count > 0');

    // Must not insert, update, delete, or detach any appointment rows
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
  });

  it('creates the expected unique index and CHECK constraint without NULLS NOT DISTINCT or dev assumptions', () => {
    const sql = fs.readFileSync(migrationSqlPath, 'utf8');

    expect(sql).toContain(
      'CREATE UNIQUE INDEX "appointments_series_id_occurrence_index_key"\n  ON "appointments"("series_id", "occurrence_index");',
    );
    expect(sql).toContain('ADD CONSTRAINT "chk_appointments_series_occurrence_index"');
    expect(sql).toContain('CHECK ("series_id" IS NULL OR "occurrence_index" IS NOT NULL)');

    // Must not use NULLS NOT DISTINCT (standalone appointments use NULL, NULL)
    expect(sql).not.toMatch(/NULLS\s+NOT\s+DISTINCT/i);

    // Must not contain hardcoded dev counts, appointment IDs, or tenant IDs
    expect(sql).not.toContain('28');
    expect(sql).not.toContain('17');
    expect(sql).not.toContain('appt_');
    expect(sql).not.toContain('tenant-kinergy-main');
  });

  it('remains aligned with Prisma Appointment @@unique([seriesId, occurrenceIndex]) and documents CHECK constraint', () => {
    const schema = fs.readFileSync(schemaPath, 'utf8');
    expect(schema).toContain(
      '@@unique([seriesId, occurrenceIndex], name: "unique_series_occurrence_appointment")',
    );
    expect(schema).toContain('chk_appointments_series_occurrence_index');
  });
});
