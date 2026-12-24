import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';

const EXPECTED_UNRESOLVED_APPOINTMENT_IDS = [
  'appt_1794341641607_ngbjo5f',
  'appt_1794341842676_l3ehq55',
  'appt_1794342056139_30r1fo2',
  'appt_1794345372501_l9a06d6',
  'appt_1794351228752_1wlcg7w',
  'appt_1794399921584_h30x53g',
  'appt_1794862829923_r55fglb',
  'appt_1794863977857_gp076yr',
  'appt_1794864066548_n5uz9uy',
  'appt_1794864143335_8az0ga2',
  'appt_1794865883097_94g5vfc',
  'appt_1794867306405_6sjfnu9',
  'appt_1794867476678_6rpbyrr',
  'appt_1794867530290_23id7oh',
  'appt_1794868264535_w2m4k1a',
  'appt_1794953662234_30ee6f1',
  'appt_1797608251776_444xn29',
] as const;

const PROTECTED_APPOINTMENT = {
  id: 'appt_1794326167014_b54pvhh',
  status: 'RESCHEDULED',
  type: 'TREATMENT',
  therapistId: 'usr-demo-therapist-001',
  tenantId: 'tenant-kinergy-main',
} as const;

const runDevBaselineDbCheck = process.env.RUN_DEV_BASELINE_DB_CHECK === 'true';
const describeDevBaselineDb = runDevBaselineDbCheck ? describe : describe.skip;

describe('PRO-05B Appointment Ownership Migration Portability & Baseline Verification', () => {
  const migrationsDir = path.resolve(__dirname, '../../../../../../../../prisma/migrations');
  const expandSqlPath = path.join(
    migrationsDir,
    '20261223000000_add_appointment_legacy_ownership_expand',
    'migration.sql',
  );
  const enforceSqlPath = path.join(
    migrationsDir,
    '20261223000001_enforce_appointment_legacy_ownership_check',
    'migration.sql',
  );

  it('keeps 20261223000000_add_appointment_legacy_ownership_expand portable and transactional', () => {
    const sql = fs.readFileSync(expandSqlPath, 'utf8');

    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
    expect(sql).toContain('CREATE TYPE "LegacyOwnershipStatus"');
    expect(sql).toContain('ADD COLUMN "tenant_id" TEXT');
    expect(sql).toContain('ADD COLUMN "ownership_status" "LegacyOwnershipStatus"');
    expect(sql).toContain('ADD COLUMN "legacy_practitioner_label" TEXT');

    // Environment-independent invariants
    expect(sql).toContain('v_total_after <> v_total_before');
    expect(sql).toContain('(v_post_verified_count + v_post_unresolved_count) <> v_total_after');
    expect(sql).toContain('"legacy_practitioner_label" = a."therapist_id"');

    // Must not hardcode development counts, IDs, or infer ownership from non-authoritative tables
    expect(sql).not.toContain('28');
    expect(sql).not.toContain('17');
    expect(sql).not.toContain(PROTECTED_APPOINTMENT.id);
    expect(sql).not.toContain(PROTECTED_APPOINTMENT.tenantId);
    expect(sql).not.toContain(PROTECTED_APPOINTMENT.therapistId);
    expect(sql).not.toContain(EXPECTED_UNRESOLVED_APPOINTMENT_IDS[0]);
    expect(sql).not.toMatch(/\bFROM\s+"?(sales|treatment_sessions|clients|rooms)"?/i);
  });

  it('keeps 20261223000001_enforce_appointment_legacy_ownership_check enforcing Option C invariants', () => {
    const sql = fs.readFileSync(enforceSqlPath, 'utf8');
    expect(sql).toContain('chk_appointments_ownership_tenant');
    expect(sql).toContain(`"ownership_status" = 'UNRESOLVED' AND "tenant_id" IS NULL`);
    expect(sql).toContain(
      `"ownership_status" IN ('VERIFIED', 'RECONCILED') AND "tenant_id" IS NOT NULL`,
    );
  });

  it('records the exact approved development baseline contract outside the migration', () => {
    expect(new Set(EXPECTED_UNRESOLVED_APPOINTMENT_IDS).size).toBe(17);
    expect(EXPECTED_UNRESOLVED_APPOINTMENT_IDS).not.toContain(PROTECTED_APPOINTMENT.id);
  });

  describeDevBaselineDb('Opt-in Read-Only kinergy_dev Baseline Verification', () => {
    it('verifies the 28-appointment baseline (11 verified, 17 unresolved, protected appt, 6 linked treatment_sessions)', async () => {
      const prisma = new PrismaClient();
      try {
        const rows = await prisma.$queryRawUnsafe<
          Array<{
            id: string;
            status: string;
            type: string;
            therapist_id: string;
            user_id: string | null;
            user_tenant_id: string | null;
          }>
        >(`
          SELECT
            a."id",
            a."status"::TEXT AS "status",
            a."type",
            a."therapist_id",
            u."id" AS "user_id",
            u."tenant_id" AS "user_tenant_id"
          FROM "appointments" a
          LEFT JOIN "users" u ON a."therapist_id" = u."id"
        `);

        expect(rows).toHaveLength(28);

        const verified = rows.filter(
          (r) => r.user_id !== null && r.user_tenant_id !== null && r.user_tenant_id.trim() !== '',
        );
        const unresolved = rows.filter(
          (r) => r.user_id === null || r.user_tenant_id === null || r.user_tenant_id.trim() === '',
        );

        expect(verified).toHaveLength(11);
        expect(unresolved).toHaveLength(17);
        expect(unresolved.map((r) => r.id).sort()).toEqual(
          [...EXPECTED_UNRESOLVED_APPOINTMENT_IDS].sort(),
        );

        const protectedRow = rows.find((r) => r.id === PROTECTED_APPOINTMENT.id);
        expect(protectedRow).toEqual({
          id: PROTECTED_APPOINTMENT.id,
          status: PROTECTED_APPOINTMENT.status,
          type: PROTECTED_APPOINTMENT.type,
          therapist_id: PROTECTED_APPOINTMENT.therapistId,
          user_id: PROTECTED_APPOINTMENT.therapistId,
          user_tenant_id: PROTECTED_APPOINTMENT.tenantId,
        });

        const linkedSessions = await prisma.$queryRawUnsafe<
          Array<{ id: string; appointment_id: string; therapist_id: string }>
        >(
          `
          SELECT "id", "appointment_id", "therapist_id"
          FROM "treatment_sessions"
          WHERE "appointment_id" = ANY($1::TEXT[])
          `,
          [...EXPECTED_UNRESOLVED_APPOINTMENT_IDS],
        );

        expect(linkedSessions).toHaveLength(6);
        for (const session of linkedSessions) {
          expect(session.therapist_id.trim().length).toBeGreaterThan(0);
        }
      } finally {
        await prisma.$disconnect();
      }
    });
  });
});
