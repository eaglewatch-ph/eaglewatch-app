// tests/lib/dar/coverage.test.ts
import { describe, it, expect } from 'vitest';
import { isCovering, type CoverageRow } from '@/lib/dar/coverage';

describe('coverage', () => {
  const row: CoverageRow = {
    id: 'cov-1',
    detachment_id: 'det-A',
    covering_employee_id: 'emp-1',
    covering_from: '2026-06-04',
    covering_until: '2026-06-10',
    revoked_at: null,
  };

  describe('isCovering', () => {
    it('returns true on covering_from (inclusive)', () => {
      expect(isCovering(row, '2026-06-04')).toBe(true);
    });
    it('returns true on covering_until (inclusive)', () => {
      expect(isCovering(row, '2026-06-10')).toBe(true);
    });
    it('returns true on a date inside the range', () => {
      expect(isCovering(row, '2026-06-07')).toBe(true);
    });
    it('returns false before covering_from', () => {
      expect(isCovering(row, '2026-06-03')).toBe(false);
    });
    it('returns false after covering_until', () => {
      expect(isCovering(row, '2026-06-11')).toBe(false);
    });
    it('returns false when revoked, even if date is in range', () => {
      const revoked: CoverageRow = { ...row, revoked_at: '2026-06-05T10:00:00Z' };
      expect(isCovering(revoked, '2026-06-07')).toBe(false);
    });
  });
});
