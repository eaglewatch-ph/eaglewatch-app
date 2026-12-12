import { describe, it, expect } from 'vitest';
import {
  computePeriodForBatch,
  cutoffRangeForBatch,
  formatDeadlineCountdown,
  halfMonthPeriodsThrough,
} from '@/lib/payroll/periods';

describe('payroll periods rule', () => {

  describe('cutoffRangeForBatch', () => {
    it('B1 first half of Jan 2027', () => {
      expect(cutoffRangeForBatch(1, 2027, 1, 'first')).toEqual({
        start_date: '2027-01-01',
        end_date:   '2027-01-15',
      });
    });
    it('B1 second half of Feb 2027 (28-day Feb)', () => {
      expect(cutoffRangeForBatch(1, 2027, 2, 'second')).toEqual({
        start_date: '2027-02-16',
        end_date:   '2027-02-28',
      });
    });
    it('B3 first half of Jan 2027', () => {
      expect(cutoffRangeForBatch(3, 2027, 1, 'first')).toEqual({
        start_date: '2027-01-03',
        end_date:   '2027-01-17',
      });
    });
    it('B3 second half of Jan 2027 wraps into Feb', () => {
      expect(cutoffRangeForBatch(3, 2027, 1, 'second')).toEqual({
        start_date: '2027-01-18',
        end_date:   '2027-02-02',
      });
    });
    it('B15 first half of Jan 2027', () => {
      expect(cutoffRangeForBatch(15, 2027, 1, 'first')).toEqual({
        start_date: '2027-01-15',
        end_date:   '2027-01-29',
      });
    });
  });

  describe('computePeriodForBatch — DMC + release', () => {
    it('B1 0127 (1-15 Jan 2027) gives DMC = next working day, release = +3 working', () => {
      // Cutoff end 2027-01-15 (Fri). end_date + 1 = Sat 16 → next working = Mon 18.
      // Release = Jan 18 + 3 working days = Tue 19, Wed 20, Thu 21.
      const p = computePeriodForBatch(1, 2027, 1, 'first');
      expect(p.start_date).toBe('2027-01-01');
      expect(p.end_date).toBe('2027-01-15');
      expect(p.dmc_submission_date).toBe('2027-01-18');
      expect(p.payroll_release_date).toBe('2027-01-21');
    });
    it('throws for batchNumber=2 (B2 SA has per-period offsets that don\'t match the rule)', () => {
      expect(() => computePeriodForBatch(2, 2027, 1, 'first')).toThrow();
    });
  });

  describe('formatDeadlineCountdown', () => {
    it('formats date plus relative for future date', () => {
      expect(formatDeadlineCountdown('2026-06-04', '2026-05-30')).toBe('Jun 4 — in 5d');
    });
    it('formats today as "Today"', () => {
      expect(formatDeadlineCountdown('2026-05-30', '2026-05-30')).toBe('Today');
    });
    it('formats overdue with negative offset', () => {
      expect(formatDeadlineCountdown('2026-05-28', '2026-05-30')).toBe('May 28 — overdue 2d');
    });
    it('formats tomorrow as "Tomorrow"', () => {
      expect(formatDeadlineCountdown('2026-05-31', '2026-05-30')).toBe('Tomorrow');
    });
  });

  describe('halfMonthPeriodsThrough', () => {
    it('starts with the half-month containing today, newest first', () => {
      expect(halfMonthPeriodsThrough('2026-10-01', 3)).toEqual([
        { id: '2026-10-1', start_date: '2026-10-01', end_date: '2026-10-15' },
        { id: '2026-09-2', start_date: '2026-09-16', end_date: '2026-09-30' },
        { id: '2026-09-1', start_date: '2026-09-01', end_date: '2026-09-15' },
      ]);
    });
    it('the 16th opens the second half; month lengths incl. leap February', () => {
      expect(halfMonthPeriodsThrough('2028-02-16', 1)).toEqual([
        { id: '2028-02-2', start_date: '2028-02-16', end_date: '2028-02-29' },
      ]);
      expect(halfMonthPeriodsThrough('2027-02-15', 2)[1]).toEqual(
        { id: '2027-01-2', start_date: '2027-01-16', end_date: '2027-01-31' },
      );
    });
    it('crosses the year boundary', () => {
      expect(halfMonthPeriodsThrough('2027-01-03', 2)[1]).toEqual(
        { id: '2026-12-2', start_date: '2026-12-16', end_date: '2026-12-31' },
      );
    });
    it('is host-zone independent (reads only the string it is given)', () => {
      const tz = process.env.TZ;
      try {
        process.env.TZ = 'Pacific/Kiritimati'; // UTC+14
        const a = halfMonthPeriodsThrough('2026-10-01', 12);
        process.env.TZ = 'Pacific/Pago_Pago'; // UTC-11
        expect(halfMonthPeriodsThrough('2026-10-01', 12)).toEqual(a);
      } finally {
        if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
      }
    });
  });
});
