import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RecurrenceFrequency } from '@kinergy-platform/core';
import {
  CancelRecurrenceSeriesRequestDto,
  CancelRecurrenceSeriesSchema,
  CreateRecurrenceSeriesRequestDto,
  CreateRecurrenceSeriesSchema,
  EditFutureOccurrencesRequestDto,
  EditFutureOccurrencesSchema,
  EditSingleOccurrenceRequestDto,
  EditSingleOccurrenceSchema,
  GenerateRecurringOccurrencesRequestDto,
  GenerateRecurringOccurrencesSchema,
  SkipOccurrenceRequestDto,
  SkipOccurrenceSchema,
  toCancelRecurrenceSeriesCommand,
  toCreateRecurrenceSeriesCommand,
  toEditFutureOccurrencesCommand,
  toEditSingleOccurrenceCommand,
  toGenerateRecurringOccurrencesCommand,
  toSkipRecurrenceOccurrenceCommand,
  validateRecurrenceIdempotencyKeyHeader,
} from '../index';

describe('Recurring Appointments DTO Validation & Command Mapping Tests', () => {
  const trustedContext = { tenantId: 'tenant-dto-1', actorId: 'actor-dto-1' };

  describe('CreateRecurrenceSeriesRequestDto & Zod Schema Validation', () => {
    const validData = {
      clientId: 'client_val_1',
      therapistId: 'therapist_val_1',
      roomId: 'room_val_1',
      serviceType: 'TREATMENT',
      frequency: RecurrenceFrequency.WEEKLY,
      startDate: '2026-09-01T09:00:00.000Z',
      endDate: '2026-12-31T23:59:59.999Z',
      maxOccurrences: 12,
      localStartTime: { hour: 9, minute: 30 },
      durationMinutes: 60,
      timezone: 'America/New_York',
      horizonDays: 60,
    };

    it('passes class-validator and Zod when valid fields are supplied', async () => {
      const dto = plainToInstance(CreateRecurrenceSeriesRequestDto, validData);
      expect(await validate(dto)).toHaveLength(0);
      expect(CreateRecurrenceSeriesSchema.safeParse(validData).success).toBe(true);
    });

    it('fails when mandatory fields, timezone, or bounds are invalid', async () => {
      const dto = plainToInstance(CreateRecurrenceSeriesRequestDto, {
        clientId: '',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: '',
        frequency: 'INVALID_FREQ' as unknown as RecurrenceFrequency,
        startDate: 'not-a-date',
        localStartTime: { hour: 25, minute: 61 },
        durationMinutes: 10,
        timezone: 'Invalid/Timezone',
      });

      const errors = await validate(dto);
      const propertyNames = errors.map((e) => e.property);
      expect(propertyNames).toContain('clientId');
      expect(propertyNames).toContain('serviceType');
      expect(propertyNames).toContain('frequency');
      expect(propertyNames).toContain('startDate');
      expect(propertyNames).toContain('localStartTime');
      expect(propertyNames).toContain('durationMinutes');
      expect(propertyNames).toContain('timezone');
      expect(
        CreateRecurrenceSeriesSchema.safeParse({ ...validData, timezone: 'Invalid/Timezone' })
          .success,
      ).toBe(false);
    });

    it('rejects body-based idempotencyKey in Zod strict schema', () => {
      expect(
        CreateRecurrenceSeriesSchema.safeParse({ ...validData, idempotencyKey: 'body-key' })
          .success,
      ).toBe(false);
    });

    it('rejects endDate <= startDate and accepts valid offset-aware date ordering', async () => {
      const equalDates = { ...validData, endDate: validData.startDate };
      const earlierEnd = { ...validData, endDate: '2026-08-01T00:00:00.000Z' };
      expect(
        (await validate(plainToInstance(CreateRecurrenceSeriesRequestDto, equalDates))).length,
      ).toBeGreaterThan(0);
      expect(
        (await validate(plainToInstance(CreateRecurrenceSeriesRequestDto, earlierEnd))).length,
      ).toBeGreaterThan(0);
      expect(CreateRecurrenceSeriesSchema.safeParse(equalDates).success).toBe(false);
      expect(CreateRecurrenceSeriesSchema.safeParse(earlierEnd).success).toBe(false);

      // Offset-aware: 10:00-04:00 (14:00Z) > 13:00Z even though '10:00' < '13:00' lexicographically
      const offsetLater = {
        ...validData,
        startDate: '2026-09-01T13:00:00.000Z',
        endDate: '2026-09-01T10:00:00-04:00',
      };
      expect(
        await validate(plainToInstance(CreateRecurrenceSeriesRequestDto, offsetLater)),
      ).toHaveLength(0);
      expect(CreateRecurrenceSeriesSchema.safeParse(offsetLater).success).toBe(true);
    });
  });

  describe('GenerateRecurringOccurrencesRequestDto & Zod Schema Validation', () => {
    it('passes with valid optional horizonDays, windowStart, and windowEnd', async () => {
      const payload = {
        horizonDays: 30,
        windowStart: '2026-09-01T00:00:00.000Z',
        windowEnd: '2026-10-01T00:00:00.000Z',
      };
      const dto = plainToInstance(GenerateRecurringOccurrencesRequestDto, payload);
      expect(await validate(dto)).toHaveLength(0);
      expect(GenerateRecurringOccurrencesSchema.safeParse(payload).success).toBe(true);
    });

    it('fails when horizonDays exceeds 90 or windowStart is invalid', async () => {
      const dto = plainToInstance(GenerateRecurringOccurrencesRequestDto, {
        horizonDays: 120,
        windowStart: 'not-iso',
      });
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toEqual(
        expect.arrayContaining(['horizonDays', 'windowStart']),
      );
      expect(
        GenerateRecurringOccurrencesSchema.safeParse({ horizonDays: 120, windowStart: 'bad' })
          .success,
      ).toBe(false);
    });

    it('rejects windowEnd <= windowStart and allows partial windows and horizon combinations', async () => {
      for (const bad of [
        { windowStart: '2026-09-01T10:00:00.000Z', windowEnd: '2026-09-01T10:00:00.000Z' },
        { windowStart: '2026-09-10T10:00:00.000Z', windowEnd: '2026-09-01T10:00:00.000Z' },
      ]) {
        const dto = plainToInstance(GenerateRecurringOccurrencesRequestDto, bad);
        const errs = await validate(dto);
        expect(errs.map((e) => e.property)).toContain('windowEnd');
        expect(GenerateRecurringOccurrencesSchema.safeParse(bad).success).toBe(false);
      }

      for (const validPartial of [
        {},
        { horizonDays: 30 },
        { windowStart: '2026-09-01T00:00:00.000Z' },
        { windowEnd: '2026-10-01T00:00:00.000Z' },
        { windowStart: '2026-09-01T00:00:00.000Z', horizonDays: 45 },
      ]) {
        const dto = plainToInstance(GenerateRecurringOccurrencesRequestDto, validPartial);
        expect(await validate(dto)).toHaveLength(0);
        expect(GenerateRecurringOccurrencesSchema.safeParse(validPartial).success).toBe(true);
      }
    });
  });

  describe('SkipOccurrenceRequestDto & Zod Schema Validation', () => {
    it('passes with non-negative occurrenceIndex and optional ISO date', async () => {
      const payload = {
        occurrenceIndex: 2,
        date: '2026-09-15T09:30:00.000Z',
        reason: 'Client vacation',
      };
      const dto = plainToInstance(SkipOccurrenceRequestDto, payload);
      expect(await validate(dto)).toHaveLength(0);
      expect(SkipOccurrenceSchema.safeParse(payload).success).toBe(true);
    });

    it('fails with negative occurrenceIndex or invalid optional date', async () => {
      const dto = plainToInstance(SkipOccurrenceRequestDto, {
        occurrenceIndex: -1,
        date: 'invalid-date',
      });
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toEqual(
        expect.arrayContaining(['occurrenceIndex', 'date']),
      );
      expect(SkipOccurrenceSchema.safeParse({ occurrenceIndex: -1 }).success).toBe(false);
    });
  });

  describe('EditSingleOccurrenceRequestDto & Zod Schema Validation', () => {
    it('passes with valid optional fields including notes', async () => {
      const payload = {
        newStartTime: '2026-09-15T14:00:00.000Z',
        newDurationMinutes: 90,
        newTherapistId: 't2',
        newRoomId: 'r2',
        notes: 'Phone confirmation',
        rescheduleReason: 'Afternoon request',
      };
      const dto = plainToInstance(EditSingleOccurrenceRequestDto, payload);
      expect(await validate(dto)).toHaveLength(0);
      expect(EditSingleOccurrenceSchema.safeParse(payload).success).toBe(true);
    });

    it('fails with invalid duration range', async () => {
      const dto = plainToInstance(EditSingleOccurrenceRequestDto, {
        newDurationMinutes: 300,
      });
      const errors = await validate(dto);
      expect(errors[0]!.property).toBe('newDurationMinutes');
      expect(EditSingleOccurrenceSchema.safeParse({ newDurationMinutes: 300 }).success).toBe(false);
    });
  });

  describe('EditFutureOccurrencesRequestDto & Zod Schema Validation', () => {
    it('passes with aligned fromOccurrenceIndex, fromDate, and optional branch fields', async () => {
      const payload = {
        fromOccurrenceIndex: 2,
        fromDate: '2026-10-01T00:00:00.000Z',
        newFrequency: RecurrenceFrequency.BIWEEKLY,
        newLocalStartTime: { hour: 11, minute: 0 },
        newDurationMinutes: 90,
        newServiceType: 'EVALUATION',
        reason: 'Switched to biweekly',
      };
      const dto = plainToInstance(EditFutureOccurrencesRequestDto, payload);
      expect(await validate(dto)).toHaveLength(0);
      expect(EditFutureOccurrencesSchema.safeParse(payload).success).toBe(true);
    });

    it('fails when fromOccurrenceIndex or fromDate is missing/invalid, or unsupported fields are present', async () => {
      const dto = plainToInstance(EditFutureOccurrencesRequestDto, {
        fromDate: 'invalid-date',
      });
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toEqual(
        expect.arrayContaining(['fromOccurrenceIndex', 'fromDate']),
      );
      expect(
        EditFutureOccurrencesSchema.safeParse({
          fromOccurrenceIndex: 1,
          fromDate: '2026-10-01T00:00:00.000Z',
          cutoffDate: '2026-10-01T00:00:00.000Z',
        }).success,
      ).toBe(false);
    });
  });

  describe('CancelRecurrenceSeriesRequestDto & Zod Schema Validation', () => {
    it('passes with required reason and optional cancelFutureMaterialized', async () => {
      const payload = {
        reason: 'Treatment course completed',
        cancelFutureMaterialized: true,
      };
      const dto = plainToInstance(CancelRecurrenceSeriesRequestDto, payload);
      expect(await validate(dto)).toHaveLength(0);
      expect(CancelRecurrenceSeriesSchema.safeParse(payload).success).toBe(true);
    });

    it('fails when required reason is missing or blank', async () => {
      const dto = plainToInstance(CancelRecurrenceSeriesRequestDto, { reason: '' });
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toContain('reason');
      expect(CancelRecurrenceSeriesSchema.safeParse({ reason: '   ' }).success).toBe(false);
    });
  });

  describe('Idempotency-Key Header Validation & Command Mapping', () => {
    it('rejects missing, blank, array, malformed, and body-conflicting Idempotency-Key headers', () => {
      expect(() => validateRecurrenceIdempotencyKeyHeader(undefined)).toThrow(BadRequestException);
      expect(() => validateRecurrenceIdempotencyKeyHeader('   ')).toThrow(BadRequestException);
      expect(() => validateRecurrenceIdempotencyKeyHeader(['k1', 'k2'])).toThrow(
        BadRequestException,
      );
      expect(() => validateRecurrenceIdempotencyKeyHeader('bad key with spaces')).toThrow(
        BadRequestException,
      );
      expect(() => validateRecurrenceIdempotencyKeyHeader('x'.repeat(129))).toThrow(
        BadRequestException,
      );
      expect(() =>
        validateRecurrenceIdempotencyKeyHeader('valid-key-1', { idempotencyKey: 'body-key' }),
      ).toThrow(BadRequestException);
      expect(validateRecurrenceIdempotencyKeyHeader('  req-idem-01_a:b  ', {})).toBe(
        'req-idem-01_a:b',
      );
    });

    it('maps all six DTOs to their exact @kinergy-platform/core commands with trusted context', () => {
      const createCmd = toCreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: '2026-09-01T09:00:00.000Z',
          localStartTime: { hour: 9, minute: 0 },
          durationMinutes: 60,
          timezone: 'UTC',
          horizonDays: 60,
        },
        'hdr-create-1',
        trustedContext,
      );
      expect(createCmd.input.idempotencyKey).toBe('hdr-create-1');
      expect(createCmd.trustedContext).toEqual(trustedContext);

      const genCmd = toGenerateRecurringOccurrencesCommand(
        'series-1',
        { horizonDays: 45, windowStart: '2026-09-01T00:00:00.000Z' },
        trustedContext,
      );
      expect(genCmd.input).toEqual({
        seriesId: 'series-1',
        horizonDays: 45,
        windowStart: '2026-09-01T00:00:00.000Z',
        windowEnd: undefined,
      });

      const skipCmd = toSkipRecurrenceOccurrenceCommand(
        'series-1',
        { occurrenceIndex: 2, date: '2026-09-15T09:00:00.000Z', reason: 'Away' },
        trustedContext,
      );
      expect(skipCmd.input).toEqual({
        seriesId: 'series-1',
        occurrenceIndex: 2,
        date: '2026-09-15T09:00:00.000Z',
        reason: 'Away',
      });

      const editSingleCmd = toEditSingleOccurrenceCommand(
        'appt-1',
        {
          newStartTime: '2026-09-15T14:00:00.000Z',
          newDurationMinutes: 60,
          newTherapistId: 't2',
          newRoomId: 'r2',
          notes: 'Moved',
          rescheduleReason: 'Client asked',
        },
        trustedContext,
      );
      expect(editSingleCmd.input).toEqual({
        appointmentId: 'appt-1',
        startTime: '2026-09-15T14:00:00.000Z',
        endTime: '2026-09-15T15:00:00.000Z',
        therapistId: 't2',
        roomId: 'r2',
        notes: 'Moved',
        reason: 'Client asked',
      });

      const editFutureCmd = toEditFutureOccurrencesCommand(
        'series-1',
        {
          fromOccurrenceIndex: 1,
          fromDate: '2026-09-08T00:00:00.000Z',
          newServiceType: 'EVALUATION',
          reason: 'Updated plan',
        },
        'hdr-ef-1',
        trustedContext,
      );
      expect(editFutureCmd.input.idempotencyKey).toBe('hdr-ef-1');
      expect(editFutureCmd.input.fromOccurrenceIndex).toBe(1);
      expect(editFutureCmd.input.fromDate).toBe('2026-09-08T00:00:00.000Z');
      expect(editFutureCmd.input.newServiceType).toBe('EVALUATION');

      const cancelCmd = toCancelRecurrenceSeriesCommand(
        'series-1',
        { reason: 'Done', cancelFutureMaterialized: false },
        trustedContext,
      );
      expect(cancelCmd.input).toEqual({
        seriesId: 'series-1',
        reason: 'Done',
        cancelFutureMaterialized: false,
      });
    });
  });
});
