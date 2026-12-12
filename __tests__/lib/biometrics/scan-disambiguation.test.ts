// __tests__/lib/biometrics/scan-disambiguation.test.ts
import { describe, it, expect } from 'vitest'
import { assignClusterToShift } from '@/lib/biometrics/scan-disambiguation'
import type { ScanCluster } from '@/lib/biometrics/types'

function cluster(iso: string): ScanCluster {
  const d = new Date(iso)
  return { guardCode: 'G1', startAt: d, endAt: d, scans: [] }
}

// Inoza Inoza-typical schedule: DS 07:00–19:00, NS 19:00–07:00 next day
const SHIFT_TIMES = { dutyDsStart: '07:00', dutyDsEnd: '19:00', dutyNsStart: '19:00', dutyNsEnd: '07:00' }

describe('assignClusterToShift', () => {
  it('06:50 PHT assigns to DS (within DS in-window: 05:00–21:00)', () => {
    const c = cluster('2026-02-05T06:50:00+08:00')
    const out = assignClusterToShift(c, SHIFT_TIMES)
    expect(out).toEqual({ workDate: '2026-02-05', shift: 'DS', side: 'in', ambiguous: false })
  })

  it('19:30 PHT assigns to NS in-side', () => {
    const c = cluster('2026-02-05T19:30:00+08:00')
    const out = assignClusterToShift(c, SHIFT_TIMES)
    expect(out).toEqual({ workDate: '2026-02-05', shift: 'NS', side: 'in', ambiguous: false })
  })

  it('05:30 PHT next-day NS-out window assigns to PREVIOUS-day NS (workDate = Feb 4)', () => {
    const c = cluster('2026-02-05T05:30:00+08:00')
    const out = assignClusterToShift(c, SHIFT_TIMES)
    expect(out).toEqual({ workDate: '2026-02-04', shift: 'NS', side: 'out', ambiguous: false })
  })

  it('flags ambiguous when scan falls in BOTH DS-in and NS-out buffer windows', () => {
    // 05:30 PHT is within DS in-buffer (05:00) AND NS out-buffer (09:00 prior NS) — depends on overlap
    // Construct a case where windows overlap: DS 07:00-19:00 buffered = 05:00-21:00; NS 19:00-07:00 buffered = 17:00-09:00 next day
    // Overlap zones: 05:00-09:00 next day (DS-in vs prior NS-out) and 17:00-21:00 (DS-out vs NS-in)
    // 18:00 falls in both DS-out (until 21:00) and NS-in (from 17:00)
    const c = cluster('2026-02-05T18:00:00+08:00')
    const out = assignClusterToShift(c, SHIFT_TIMES)
    expect(out).not.toBeNull()
    expect(out!.ambiguous).toBe(true)
  })

  it('single-shift detachment (NS times = null) falls back to DS for all scans', () => {
    const c = cluster('2026-02-05T19:30:00+08:00')
    const out = assignClusterToShift(c, { dutyDsStart: '07:00', dutyDsEnd: '19:00', dutyNsStart: null, dutyNsEnd: null })
    expect(out).not.toBeNull()
    expect(out!.shift).toBe('DS')
    expect(out!.ambiguous).toBe(false)
  })

  it('returns null when scan is outside all buffered windows', () => {
    const c = cluster('2026-02-05T12:00:00+08:00')   // Midday — outside DS in-side (05:00-09:00 close to start) and DS out-side (17:00-21:00). Mid-shift scans = ignored.
    const out = assignClusterToShift(c, SHIFT_TIMES)
    expect(out).toBeNull()
  })
})
