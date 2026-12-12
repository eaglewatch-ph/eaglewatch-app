import { describe, it, expect } from 'vitest';
import { snapToWorkingDay, addWorkingDays, isWorkingDay } from '@/lib/payroll/pht-working-days';

describe('PHT working days', () => {
  describe('isWorkingDay', () => {
    it('returns true for a Wednesday', () => {
      expect(isWorkingDay('2026-01-14')).toBe(true);
    });
    it('returns false for a Saturday', () => {
      expect(isWorkingDay('2026-01-17')).toBe(false);
    });
    it('returns false for a Sunday', () => {
      expect(isWorkingDay('2026-01-18')).toBe(false);
    });
    it('treats a weekday public holiday as a working day (holidays are not tracked)', () => {
      expect(isWorkingDay('2026-01-01')).toBe(true);
    });
  });

  describe('snapToWorkingDay', () => {
    it('returns the same day if input is already a working day', () => {
      expect(snapToWorkingDay('2026-01-14')).toBe('2026-01-14');
    });
    it('skips Saturday to Monday', () => {
      expect(snapToWorkingDay('2026-01-17')).toBe('2026-01-19');
    });
    it('skips Sunday to Monday', () => {
      expect(snapToWorkingDay('2026-01-18')).toBe('2026-01-19');
    });
  });

  describe('addWorkingDays', () => {
    it('adds 3 working days from a Monday', () => {
      // Mon 2026-01-19 → Thu 2026-01-22
      expect(addWorkingDays('2026-01-19', 3)).toBe('2026-01-22');
    });
    it('adds 3 working days from a Friday (skips weekend)', () => {
      // Fri 2026-01-16 → Mon 2026-01-19 (1) → Tue 2026-01-20 (2) → Wed 2026-01-21 (3)
      expect(addWorkingDays('2026-01-16', 3)).toBe('2026-01-21');
    });
    it('adds 0 working days returns input', () => {
      expect(addWorkingDays('2026-01-14', 0)).toBe('2026-01-14');
    });
    it('adds 1 working day from a Saturday (skips to Mon)', () => {
      // Sat 2026-01-17 → Sun 18 (not working) → Mon 19 (working, +1)
      expect(addWorkingDays('2026-01-17', 1)).toBe('2026-01-19');
    });
  });
});
