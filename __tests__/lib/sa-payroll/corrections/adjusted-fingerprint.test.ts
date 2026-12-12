import { describe, it, expect } from 'vitest'
import { approvalFingerprint, bindFingerprintToTime } from '@/lib/sa-payroll/corrections/adjusted-fingerprint'

describe('bindFingerprintToTime / approvalFingerprint', () => {
  const FP = 'a'.repeat(64)
  it('is a different value from the plain hash and is stable', () => {
    const t = bindFingerprintToTime(FP, '2026-05-05T11:30:00.000Z')
    expect(t).toMatch(/^[0-9a-f]{64}$/)
    expect(t).not.toBe(FP)
    expect(bindFingerprintToTime(FP, '2026-05-05T11:30:00.000Z')).toBe(t)
  })
  it('two times in the SAME window (same row hash) give different tokens; one millisecond is enough', () => {
    expect(bindFingerprintToTime(FP, '2026-05-05T11:30:00.000Z')).not.toBe(bindFingerprintToTime(FP, '2026-05-05T11:45:00.000Z'))
    expect(bindFingerprintToTime(FP, '2026-05-05T11:30:00.000Z')).not.toBe(bindFingerprintToTime(FP, '2026-05-05T11:30:00.001Z'))
  })
  it('the same instant spelled differently gives the same token (offset form)', () => {
    expect(bindFingerprintToTime(FP, '2026-05-05T19:30:00+08:00')).toBe(bindFingerprintToTime(FP, '2026-05-05T11:30:00.000Z'))
  })
  it('a different row hash gives a different token', () => {
    expect(bindFingerprintToTime('b'.repeat(64), '2026-05-05T11:30:00.000Z')).not.toBe(bindFingerprintToTime(FP, '2026-05-05T11:30:00.000Z'))
  })
  it('no adjusted time -> the plain hash, untouched', () => {
    expect(approvalFingerprint(FP, null)).toBe(FP)
    expect(approvalFingerprint(FP, '2026-05-05T11:30:00.000Z')).toBe(bindFingerprintToTime(FP, '2026-05-05T11:30:00.000Z'))
  })
})
