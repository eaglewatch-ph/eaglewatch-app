import { describe, it, expect } from 'vitest';
import { DAR_STATUS_CODES, isPresentCode, isLeaveCode, claimsPayrollRow, statusColor } from '@/lib/dar/status-codes';

describe('DAR status codes', () => {
  it('exposes 16 canonical codes', () => {
    expect(DAR_STATUS_CODES).toHaveLength(16);
  });
  it('isPresentCode returns true only for present/AUGMENT', () => {
    expect(isPresentCode('present')).toBe(true);
    expect(isPresentCode('AUGMENT')).toBe(true);
    expect(isPresentCode('day_off')).toBe(false);
    expect(isPresentCode('VL')).toBe(false);
  });
  it('BORROWED is NOT present — the guard is at another site', () => {
    // Owner ruling 2026-09-11 (migration 20260911200000): the home site files
    // them BORROWED, the HOST site's DAR owns their one dtr_entries row. So a
    // BORROWED row needs no time in (PR1's gate keys on this) and must not be
    // expected to produce a biometric scan on the home site's device.
    expect(isPresentCode('BORROWED')).toBe(false);
    expect(isLeaveCode('BORROWED')).toBe(false);
  });
  it('claimsPayrollRow is false ONLY for BORROWED', () => {
    // Not the same question as isPresentCode: a leave code is not present but
    // still writes a dtr row with 0 hours, which would overwrite the host
    // site's real hours. BORROWED writes nothing at all.
    expect(claimsPayrollRow('BORROWED')).toBe(false);
    for (const c of DAR_STATUS_CODES.map(s => s.code).filter(c => c !== 'BORROWED')) {
      expect(claimsPayrollRow(c), `${c} must still claim a payroll row`).toBe(true);
    }
  });
  it('isLeaveCode covers all EIGHT leave codes, not just the five', () => {
    // TRN/EDL/201L were missing — the same five-instead-of-eight slip that
    // lib/movements/leave-window.ts exists to prevent on the movement side.
    for (const c of ['VL','EL','SL','PL','ML','TRN','EDL','201L']) {
      expect(isLeaveCode(c), `${c} should be a leave code`).toBe(true);
    }
    expect(isLeaveCode('present')).toBe(false);
    expect(isLeaveCode('day_off')).toBe(false);
  });
  it('isLeaveCode excludes the four unavailable-but-not-resting codes', () => {
    // These map to DTR `absent`, never `leave` — DTR `leave` credits a rest
    // day to the duty-streak rule (see migration 20260907190000).
    for (const c of ['AWOL','SUSP','UI','RTB']) {
      expect(isLeaveCode(c), `${c} must not count as leave`).toBe(false);
    }
  });
  it('statusColor maps codes to tailwind roots', () => {
    expect(statusColor('present')).toBe('emerald');
    expect(statusColor('AWOL')).toBe('rose');
    expect(statusColor('TRN')).toBe('violet');
  });
});
