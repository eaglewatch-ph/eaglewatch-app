// __tests__/lib/biometrics/dedup-scans.test.ts
import { describe, it, expect } from 'vitest'
import { clusterScans } from '@/lib/biometrics/dedup-scans'
import type { RawScan } from '@/lib/biometrics/types'

function scan(guard: string, iso: string, type: 'IN'|'OUT' = 'IN', idx = 0): RawScan {
  return { guardCode: guard, csvRowIndex: idx, deviceNo: null, reportedType: type, scannedAt: new Date(iso) }
}

describe('clusterScans (60s window)', () => {
  it('collapses 3 IN scans within 36s into one cluster', () => {
    const scans = [
      scan('G1', '2026-02-05T06:48:12+08:00', 'IN', 1),
      scan('G1', '2026-02-05T06:48:31+08:00', 'IN', 2),
      scan('G1', '2026-02-05T06:48:47+08:00', 'IN', 3),
    ]
    const out = clusterScans(scans)
    expect(out).toHaveLength(1)
    expect(out[0].scans).toHaveLength(3)
    expect(out[0].startAt.toISOString()).toBe('2026-02-04T22:48:12.000Z')
    expect(out[0].endAt.toISOString()).toBe('2026-02-04T22:48:47.000Z')
  })

  it('keeps separate clusters when gap > 60s', () => {
    const scans = [
      scan('G1', '2026-02-05T06:48:00+08:00', 'IN', 1),
      scan('G1', '2026-02-05T06:49:30+08:00', 'IN', 2),  // 90s later
    ]
    expect(clusterScans(scans)).toHaveLength(2)
  })

  it('clusters by guard, independently — interleaved scans split correctly', () => {
    const scans = [
      scan('G1', '2026-02-05T06:48:00+08:00', 'IN', 1),
      scan('G2', '2026-02-05T06:48:15+08:00', 'IN', 2),
      scan('G1', '2026-02-05T06:48:30+08:00', 'IN', 3),
    ]
    const out = clusterScans(scans)
    expect(out).toHaveLength(2)
    const g1 = out.find(c => c.guardCode === 'G1')!
    const g2 = out.find(c => c.guardCode === 'G2')!
    expect(g1.scans).toHaveLength(2)
    expect(g2.scans).toHaveLength(1)
  })

  it('returns empty array for empty input', () => {
    expect(clusterScans([])).toEqual([])
  })

  it('preserves scan ordering inside cluster (by scannedAt ascending)', () => {
    const scans = [
      scan('G1', '2026-02-05T06:48:47+08:00', 'IN', 3),
      scan('G1', '2026-02-05T06:48:12+08:00', 'IN', 1),
      scan('G1', '2026-02-05T06:48:31+08:00', 'IN', 2),
    ]
    const out = clusterScans(scans)
    expect(out[0].scans.map(s => s.csvRowIndex)).toEqual([1, 2, 3])
  })
})
