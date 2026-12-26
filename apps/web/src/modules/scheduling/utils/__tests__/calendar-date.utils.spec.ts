import {
  FACILITY_TIMEZONE,
  calculateSlotPosition,
  formatFacilityDate,
  formatFacilityTime,
  getFacilityDateString,
  facilityDateTimeToUtcIso,
  facilityDayStartToUtcIso,
  facilityDayEndToUtcIso,
  addMinutesToIso,
  getDayRange,
  getMonthRange,
  getTodayFacilityDate,
  getWeekRange,
  navigatePeriod,
  parseDateString,
  toDateString,
  parseLocalTimeString,
  generateOccurrencePreviewDates,
} from '../calendar-date.utils';
import { formatFacilityTime as formatAvailabilitySlotTime } from '../../../intelligence/assistant/components/availability-slot-selector';

describe('Calendar Date & Facility Timezone Utilities', () => {
  describe('Facility Timezone Constants', () => {
    it('uses America/La_Paz as authoritative facility timezone', () => {
      expect(FACILITY_TIMEZONE).toBe('America/La_Paz');
    });

    it('returns today as a valid YYYY-MM-DD string', () => {
      const today = getTodayFacilityDate();
      expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  });

  describe('formatFacilityTime', () => {
    it('formats UTC ISO strings in facility timezone (EDT is UTC-4 in October)', () => {
      // 14:00 UTC = 10:00 AM EDT (America/New_York)
      const formatted = formatFacilityTime('2026-10-24T14:00:00.000Z');
      expect(formatted).toBe('10:00 AM');
    });

    it('formats afternoon facility times correctly', () => {
      // 19:30 UTC = 3:30 PM EDT
      const formatted = formatFacilityTime('2026-10-24T19:30:00.000Z');
      expect(formatted).toBe('3:30 PM');
    });

    it('returns empty string for invalid dates', () => {
      expect(formatFacilityTime('')).toBe('');
      expect(formatFacilityTime('invalid-date')).toBe('');
    });
  });

  describe('formatFacilityDate', () => {
    it('formats a date string into readable format in facility timezone', () => {
      const formatted = formatFacilityDate('2026-10-24');
      expect(formatted).toContain('Oct 24, 2026');
    });

    it('formats an ISO timestamp string into readable date', () => {
      const formatted = formatFacilityDate('2026-10-24T14:00:00.000Z');
      expect(formatted).toContain('Oct 24, 2026');
    });

    it('returns empty string for empty input', () => {
      expect(formatFacilityDate('')).toBe('');
    });
  });

  describe('facilityDateTimeToUtcIso and addMinutesToIso', () => {
    it('converts facility-local date and time to UTC ISO string in EDT (UTC-4)', () => {
      // 10:00 AM EDT on Oct 24, 2026 is 14:00:00 UTC
      const utcIso = facilityDateTimeToUtcIso('2026-10-24', '10:00');
      expect(utcIso).toBe('2026-10-24T14:00:00.000Z');
      expect(formatFacilityTime(utcIso)).toBe('10:00 AM');
    });

    it('converts facility-local date and time to UTC ISO string in January (UTC-4 in America/La_Paz)', () => {
      // 10:00 AM BOT on Jan 15, 2026 is 14:00:00 UTC
      const utcIso = facilityDateTimeToUtcIso('2026-01-15', '10:00');
      expect(utcIso).toBe('2026-01-15T14:00:00.000Z');
      expect(formatFacilityTime(utcIso)).toBe('10:00 AM');
    });

    it('converts December 2026 Cochabamba local time (10:00) to UTC and back consistently with availability formatting', () => {
      const utcIso = facilityDateTimeToUtcIso('2026-12-26', '10:00');
      expect(utcIso).toBe('2026-12-26T14:00:00.000Z');
      expect(formatFacilityTime(utcIso)).toBe('10:00 AM');
      expect(formatAvailabilitySlotTime(utcIso, 'America/La_Paz', '10:00')).toBe('10:00');
      expect(getFacilityDateString(utcIso)).toBe('2026-12-26');
    });

    it('adds minutes accurately to UTC ISO string', () => {
      const start = '2026-10-24T14:00:00.000Z';
      const end = addMinutesToIso(start, 60);
      expect(end).toBe('2026-10-24T15:00:00.000Z');
      expect(formatFacilityTime(end)).toBe('11:00 AM');
    });

    it('handles empty inputs safely', () => {
      expect(facilityDateTimeToUtcIso('', '')).toBe('');
      expect(addMinutesToIso('', 60)).toBe('');
    });
  });

  describe('parseDateString and toDateString', () => {
    it('parses YYYY-MM-DD into numbers (with 0-indexed month)', () => {
      const parsed = parseDateString('2026-10-24');
      expect(parsed).toEqual({ year: 2026, month: 9, day: 24 });
    });

    it('formats year, month, day into padded YYYY-MM-DD string', () => {
      expect(toDateString(2026, 9, 24)).toBe('2026-10-24');
      expect(toDateString(2026, 0, 5)).toBe('2026-01-05');
    });
  });

  describe('facilityDayStartToUtcIso and facilityDayEndToUtcIso', () => {
    it('converts facility-local day boundaries to UTC ISO in EDT (UTC-4)', () => {
      // Oct 24, 2026 in America/New_York (EDT)
      const start = facilityDayStartToUtcIso('2026-10-24');
      const end = facilityDayEndToUtcIso('2026-10-24');

      expect(start).toBe('2026-10-24T04:00:00.000Z'); // 00:00 EDT = 04:00 UTC
      expect(end).toBe('2026-10-25T03:59:59.999Z'); // 23:59:59.999 EDT = 03:59:59.999 UTC
      expect(formatFacilityDate(start)).toContain('Oct 24, 2026');
      expect(formatFacilityDate(end)).toContain('Oct 24, 2026');
      expect(formatFacilityTime(start)).toBe('12:00 AM');
      expect(formatFacilityTime(end)).toBe('11:59 PM');
    });

    it('converts facility-local day boundaries to UTC ISO in January and December (UTC-4 year-round)', () => {
      // Jan 15, 2026 in America/La_Paz (UTC-4)
      const start = facilityDayStartToUtcIso('2026-01-15');
      const end = facilityDayEndToUtcIso('2026-01-15');

      expect(start).toBe('2026-01-15T04:00:00.000Z'); // 00:00 BOT = 04:00 UTC
      expect(end).toBe('2026-01-16T03:59:59.999Z'); // 23:59:59.999 BOT = 03:59:59.999 UTC
      expect(formatFacilityDate(start)).toContain('Jan 15, 2026');
      expect(formatFacilityDate(end)).toContain('Jan 15, 2026');

      // Dec 26, 2026 in America/La_Paz (UTC-4)
      expect(facilityDayStartToUtcIso('2026-12-26')).toBe('2026-12-26T04:00:00.000Z');
      expect(facilityDayEndToUtcIso('2026-12-26')).toBe('2026-12-27T03:59:59.999Z');
      // 23:30 local on Dec 26 (03:30Z on Dec 27) must map to local calendar day 2026-12-26
      expect(getFacilityDateString('2026-12-27T03:30:00.000Z')).toBe('2026-12-26');
    });

    it('keeps 24-hour days year-round in America/La_Paz (Nov 1 and Mar 8 have no DST transitions)', () => {
      const novStart = facilityDayStartToUtcIso('2026-11-01');
      const novEnd = facilityDayEndToUtcIso('2026-11-01');
      expect(novStart).toBe('2026-11-01T04:00:00.000Z');
      expect(novEnd).toBe('2026-11-02T03:59:59.999Z');
      expect((new Date(novEnd).getTime() - new Date(novStart).getTime() + 1) / 3600000).toBe(24);

      const marStart = facilityDayStartToUtcIso('2026-03-08');
      const marEnd = facilityDayEndToUtcIso('2026-03-08');
      expect(marStart).toBe('2026-03-08T04:00:00.000Z');
      expect(marEnd).toBe('2026-03-09T03:59:59.999Z');
      expect((new Date(marEnd).getTime() - new Date(marStart).getTime() + 1) / 3600000).toBe(24);
    });
  });

  describe('getWeekRange', () => {
    it('computes 7-day Monday to Sunday week range aligned to facility midnight boundaries', () => {
      // 2026-10-24 is a Saturday
      const week = getWeekRange('2026-10-24');
      expect(week.days).toHaveLength(7);
      expect(week.days[0]!.dayName).toBe('Mon');
      expect(week.days[0]!.dateString).toBe('2026-10-19');
      expect(week.days[6]!.dayName).toBe('Sun');
      expect(week.days[6]!.dateString).toBe('2026-10-25');
      expect(week.rangeTitle).toContain('Oct 19');
      expect(week.rangeTitle).toContain('Oct 25, 2026');
      // Aligned to facility midnight: Oct 19 00:00 EDT = 04:00 UTC; Oct 25 23:59:59.999 EDT = Oct 26 03:59:59.999 UTC
      expect(week.startDate).toBe('2026-10-19T04:00:00.000Z');
      expect(week.endDate).toBe('2026-10-26T03:59:59.999Z');
    });
  });

  describe('getDayRange', () => {
    it('computes single day boundaries in facility timezone', () => {
      const day = getDayRange('2026-10-24');
      expect(day.startDate).toBe('2026-10-24T04:00:00.000Z');
      expect(day.endDate).toBe('2026-10-25T03:59:59.999Z');
      expect(day.rangeTitle).toContain('October 24, 2026');
    });
  });

  describe('getMonthRange', () => {
    it('computes complete calendar month grid boundaries aligned to facility timezone', () => {
      const month = getMonthRange('2026-10-24');
      expect(month.rangeTitle).toBe('October 2026');
      expect(month.monthGridDays.length).toBeGreaterThanOrEqual(28);
      // First day of grid is Monday
      expect(month.monthGridDays[0]!.dayName).toBe('Mon');
      // Last day of grid is Sunday
      expect(month.monthGridDays[month.monthGridDays.length - 1]!.dayName).toBe('Sun');
      expect(month.startDate).toBe('2026-09-28T04:00:00.000Z'); // Starts on Monday Sep 28 BOT
      expect(month.endDate).toBe('2026-11-02T03:59:59.999Z'); // Ends on Sunday Nov 1 BOT (UTC-4)
    });
  });

  describe('navigatePeriod', () => {
    it('navigates days forward and backward', () => {
      expect(navigatePeriod('2026-10-24', 'next', 'day')).toBe('2026-10-25');
      expect(navigatePeriod('2026-10-24', 'prev', 'day')).toBe('2026-10-23');
      // Cross month boundary
      expect(navigatePeriod('2026-10-31', 'next', 'day')).toBe('2026-11-01');
      expect(navigatePeriod('2026-11-01', 'prev', 'day')).toBe('2026-10-31');
    });

    it('navigates weeks forward and backward by 7 days', () => {
      expect(navigatePeriod('2026-10-24', 'next', 'week')).toBe('2026-10-31');
      expect(navigatePeriod('2026-10-24', 'prev', 'week')).toBe('2026-10-17');
    });

    it('navigates months forward and backward with day clamping', () => {
      expect(navigatePeriod('2026-10-15', 'next', 'month')).toBe('2026-11-15');
      expect(navigatePeriod('2026-10-15', 'prev', 'month')).toBe('2026-09-15');
      // Clamping: Oct 31 -> Nov 30 (Nov has 30 days)
      expect(navigatePeriod('2026-10-31', 'next', 'month')).toBe('2026-11-30');
      // Clamping: Jan 31 -> Feb 28
      expect(navigatePeriod('2026-01-31', 'next', 'month')).toBe('2026-02-28');
    });
  });

  describe('calculateSlotPosition', () => {
    it('calculates top and height percentage for 8am-8pm grid (12 hours = 720 minutes)', () => {
      // 10:00 AM EDT is 2 hours (120 mins) into an 8am start (120/720 = 16.67%)
      // 10:00 AM to 11:00 AM is 1 hour (60 mins) duration (60/720 = 8.33%)
      // 10:00 AM EDT = 14:00 UTC
      // 11:00 AM EDT = 15:00 UTC
      const { topPercent, heightPercent } = calculateSlotPosition(
        '2026-10-24T14:00:00.000Z',
        '2026-10-24T15:00:00.000Z',
        8,
        20,
      );

      expect(topPercent).toBeCloseTo(16.67, 1);
      expect(heightPercent).toBeCloseTo(8.33, 1);
    });

    it('clamps slot within bounds if start or end exceeds visible hours', () => {
      // 7:00 AM EDT (before 8:00 AM grid start)
      const { topPercent } = calculateSlotPosition(
        '2026-10-24T11:00:00.000Z', // 7am EDT
        '2026-10-24T13:00:00.000Z', // 9am EDT
        8,
        20,
      );

      expect(topPercent).toBe(0);
    });

    it('gracefully handles appointments spanning midnight into next calendar day', () => {
      // 11:30 PM EDT on Oct 24 (23:30) to 12:30 AM EDT on Oct 25 (00:30)
      // 23:30 EDT = Oct 25 03:30 UTC
      // 00:30 EDT = Oct 25 04:30 UTC
      const { topPercent, heightPercent } = calculateSlotPosition(
        '2026-10-25T03:30:00.000Z',
        '2026-10-25T04:30:00.000Z',
        8,
        24, // 8am to midnight grid
      );

      // Start at 23:30 in 8-24 grid (15.5 hours into 16 hour grid = 930/960 = 96.88%)
      expect(topPercent).toBeCloseTo(96.88, 1);
      // Visible duration is from 23:30 to 24:00 (30 mins = 30/960 = 3.12%)
      expect(heightPercent).toBeCloseTo(3.12, 1);
    });

    it('positions midnight (00:00) appointments at top of 0-24 grid', () => {
      // 12:00 AM EDT = 04:00 UTC
      const { topPercent } = calculateSlotPosition(
        '2026-10-24T04:00:00.000Z',
        '2026-10-24T05:00:00.000Z',
        0,
        24,
      );

      expect(topPercent).toBe(0);
    });
  });

  describe('parseLocalTimeString', () => {
    it('parses valid HH:mm into numeric hour and minute', () => {
      expect(parseLocalTimeString('09:30')).toEqual({ hour: 9, minute: 30 });
      expect(parseLocalTimeString('14:45')).toEqual({ hour: 14, minute: 45 });
      expect(parseLocalTimeString('00:00')).toEqual({ hour: 0, minute: 0 });
    });

    it('handles empty or malformed strings with fallback defaults', () => {
      expect(parseLocalTimeString('')).toEqual({ hour: 9, minute: 0 });
      expect(parseLocalTimeString('invalid')).toEqual({ hour: 9, minute: 0 });
    });
  });

  describe('generateOccurrencePreviewDates', () => {
    it('generates weekly occurrences stepping by 7 days', () => {
      const dates = generateOccurrencePreviewDates({
        startDateStr: '2026-10-24',
        timeStr: '10:00',
        frequency: 'WEEKLY',
        maxCount: 4,
      });

      expect(dates).toHaveLength(4);
      expect(dates.map((d: { dateStr: string }) => d.dateStr)).toEqual([
        '2026-10-24',
        '2026-10-31',
        '2026-11-07',
        '2026-11-14',
      ]);
    });

    it('generates biweekly occurrences stepping by 14 days', () => {
      const dates = generateOccurrencePreviewDates({
        startDateStr: '2026-10-24',
        timeStr: '10:00',
        frequency: 'BIWEEKLY',
        maxCount: 3,
      });

      expect(dates).toHaveLength(3);
      expect(dates.map((d: { dateStr: string }) => d.dateStr)).toEqual([
        '2026-10-24',
        '2026-11-07',
        '2026-11-21',
      ]);
    });

    it('generates monthly occurrences with month clamping', () => {
      const dates = generateOccurrencePreviewDates({
        startDateStr: '2026-01-31',
        timeStr: '10:00',
        frequency: 'MONTHLY',
        maxCount: 4,
      });

      expect(dates).toHaveLength(4);
      expect(dates.map((d: { dateStr: string }) => d.dateStr)).toEqual([
        '2026-01-31',
        '2026-02-28', // Clamped to 28
        '2026-03-31',
        '2026-04-30', // Clamped to 30
      ]);
    });

    it('respects endDateStr termination limit', () => {
      const dates = generateOccurrencePreviewDates({
        startDateStr: '2026-10-24',
        timeStr: '10:00',
        frequency: 'WEEKLY',
        maxCount: 10,
        endDateStr: '2026-11-05',
      });

      expect(dates).toHaveLength(2); // 2026-10-24 and 2026-10-31, 2026-11-07 is past limit
      expect(dates.map((d: { dateStr: string }) => d.dateStr)).toEqual([
        '2026-10-24',
        '2026-10-31',
      ]);
    });
  });
});
