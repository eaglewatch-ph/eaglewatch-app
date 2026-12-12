import { describe, it, expect } from 'vitest';
import { classifyLate } from '@/lib/dar/late-badge';

const SHIFT_START = new Date('2026-05-20T07:00:00+08:00');
const MOUNTING_CUTOFF_MINS = 15;

describe('classifyLate', () => {
  it('returns "on_time" when arriving at or before mounting cutoff', () => {
    const arrived = new Date('2026-05-20T06:44:00+08:00');
    expect(classifyLate(arrived, SHIFT_START, MOUNTING_CUTOFF_MINS))
      .toEqual({ tier: 'on_time', minutes: 0 });
  });
  it('returns "mount" amber when past cutoff but before shift_start', () => {
    const arrived = new Date('2026-05-20T06:50:00+08:00');
    expect(classifyLate(arrived, SHIFT_START, MOUNTING_CUTOFF_MINS))
      .toEqual({ tier: 'mount', minutes: 5 });
  });
  it('returns "duty" red when past shift_start', () => {
    const arrived = new Date('2026-05-20T07:10:00+08:00');
    expect(classifyLate(arrived, SHIFT_START, MOUNTING_CUTOFF_MINS))
      .toEqual({ tier: 'duty', minutes: 10 });
  });
  it('clamps negative minutes to 0', () => {
    const arrived = new Date('2026-05-20T05:00:00+08:00');
    expect(classifyLate(arrived, SHIFT_START, MOUNTING_CUTOFF_MINS).minutes).toBe(0);
  });
});
