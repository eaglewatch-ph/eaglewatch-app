import { describe, it, expect } from 'vitest';
import { commandDayOffViolation, parsePattern, equitableN } from '@/lib/dar/md-bdo';

describe('parsePattern', () => {
  it('parses "4:1" / "5:1" / "6:1"', () => {
    expect(parsePattern('4:1')).toEqual({ work: 4, off: 1 });
    expect(parsePattern('5:1')).toEqual({ work: 5, off: 1 });
    expect(parsePattern('6:1')).toEqual({ work: 6, off: 1 });
  });
  it('returns null for unknown or null', () => {
    expect(parsePattern(null)).toBeNull();
    expect(parsePattern('weird')).toBeNull();
  });
});

describe('equitableN', () => {
  it('returns floor(regulars/relievers)', () => {
    expect(equitableN(12, 3)).toBe(4);
    expect(equitableN(13, 3)).toBe(4);
  });
  it('returns 0 when no relievers', () => {
    expect(equitableN(12, 0)).toBe(0);
  });
});

describe('commandDayOffViolation', () => {
  it('returns null when role-holder is on their assigned weekday off', () => {
    expect(commandDayOffViolation({
      role: 'dc',
      assignedDayOff: 'monday',
      workDate: new Date('2026-05-18T12:00:00+08:00'),
      hadDayOffCode: true,
    })).toBeNull();
  });
  it('returns violation when role-holder takes off on a non-assigned weekday', () => {
    expect(commandDayOffViolation({
      role: 'dc',
      assignedDayOff: 'monday',
      workDate: new Date('2026-05-20T12:00:00+08:00'),
      hadDayOffCode: true,
    })).toEqual({ role: 'dc', expected: 'monday', took: 'wednesday' });
  });
  it('null when assignedDayOff is null/standard (defers to equitable rule)', () => {
    expect(commandDayOffViolation({
      role: 'dc', assignedDayOff: null,
      workDate: new Date('2026-05-20T12:00:00+08:00'),
      hadDayOffCode: true,
    })).toBeNull();
    expect(commandDayOffViolation({
      role: 'dc', assignedDayOff: 'standard',
      workDate: new Date('2026-05-20T12:00:00+08:00'),
      hadDayOffCode: true,
    })).toBeNull();
  });
});
