// __tests__/lib/biometrics/scan-events.test.ts
import { describe, it, expect } from 'vitest'
import { deriveEvents } from '@/lib/biometrics/scan-events'
import type { ScanCluster, ShiftAssignment } from '@/lib/biometrics/types'

const SHIFT_TIMES = { dutyDsStart: '07:00', dutyDsEnd: '19:00', dutyNsStart: '19:00', dutyNsEnd: '07:00' }

function cluster(iso: string, n: number, rows: number[]): ScanCluster {
  const d = new Date(iso)
  return {
    guardCode: 'G1',
    startAt: d,
    endAt: d,
    scans: rows.map((r, i) => ({
      csvRowIndex: r, guardCode: 'G1', deviceNo: null, reportedType: 'IN', scannedAt: d,
    })),
  }
}

describe('deriveEvents', () => {
  it('pairs an in-side cluster with an out-side cluster on the same shift', () => {
    const c1 = cluster('2026-02-05T06:50:00+08:00', 3, [1, 2, 3])
    const c2 = cluster('2026-02-05T19:05:00+08:00', 2, [4, 5])
    const events = deriveEvents([c1, c2], SHIFT_TIMES)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      guardCode: 'G1', workDate: '2026-02-05', shift: 'DS',
      eventType: 'paired',
      clusterSizeIn: 3, clusterSizeOut: 2,
      sourceScanCsvRows: [1, 2, 3, 4, 5],
    })
    expect(events[0].inAt!.toISOString()).toBe('2026-02-04T22:50:00.000Z')
    expect(events[0].outAt!.toISOString()).toBe('2026-02-05T11:05:00.000Z')
  })

  it('emits orphan_in when no out-side cluster matches', () => {
    const c1 = cluster('2026-02-05T06:50:00+08:00', 1, [1])
    const events = deriveEvents([c1], SHIFT_TIMES)
    expect(events).toHaveLength(1)
    expect(events[0].eventType).toBe('orphan_in')
    expect(events[0].inAt).not.toBeNull()
    expect(events[0].outAt).toBeNull()
  })

  it('emits orphan_out when no in-side cluster matches', () => {
    const c2 = cluster('2026-02-05T19:05:00+08:00', 1, [1])
    const events = deriveEvents([c2], SHIFT_TIMES)
    expect(events).toHaveLength(1)
    expect(events[0].eventType).toBe('orphan_out')
    expect(events[0].inAt).toBeNull()
    expect(events[0].outAt).not.toBeNull()
  })

  it('emits ambiguous when assignment is ambiguous', () => {
    // 18:00 → ambiguous DS-out vs NS-in overlap
    const c = cluster('2026-02-05T18:00:00+08:00', 1, [1])
    const events = deriveEvents([c], SHIFT_TIMES)
    expect(events).toHaveLength(1)
    expect(events[0].eventType).toBe('ambiguous')
  })

  it('drops clusters that fall outside all shift windows', () => {
    const c = cluster('2026-02-05T12:00:00+08:00', 1, [1]) // mid-shift, no buffer match
    const events = deriveEvents([c], SHIFT_TIMES)
    expect(events).toHaveLength(0)
  })
})
