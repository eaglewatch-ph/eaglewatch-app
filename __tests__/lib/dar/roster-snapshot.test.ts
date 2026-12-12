import { describe, it, expect } from 'vitest';
import { computeRosterSnapshot } from '@/lib/dar/roster-snapshot';

describe('computeRosterSnapshot', () => {
  it('counts regulars (employee_type=regular) and relievers (=reliever)', () => {
    const employees = [
      { id: 'a', employee_type: 'regular' },
      { id: 'b', employee_type: 'regular' },
      { id: 'c', employee_type: 'regular' },
      { id: 'd', employee_type: 'reliever' },
    ];
    expect(computeRosterSnapshot(employees as any)).toEqual({
      regular_count: 3, reliever_count: 1, equitable_n: 3,
    });
  });
  it('equitable_n = 0 when no relievers', () => {
    const employees = [{ id: 'a', employee_type: 'regular' }];
    expect(computeRosterSnapshot(employees as any)).toEqual({
      regular_count: 1, reliever_count: 0, equitable_n: 0,
    });
  });
});
