import { describe, it, expect } from 'vitest'
import {
  computeBelowTargetAreas, decideShiftDigest, buildShiftDigestMessage,
  readDigestCursor, writeDigestCursor,
} from './end-of-shift-digest'
import type { ComplianceCell } from './compliance'

const cell = (over: Partial<ComplianceCell>): ComplianceCell => ({
  assignment_id: 'a', supervisory_post_id: 's', area_code: 'T1', area_name: 'Tower 1',
  shift: 'DS', day: '2026-07-07', filed: 0, required: 0,
  supervisor_employee_id: null, supervisor_name: null, dar_filed: false, ...over,
})

describe('computeBelowTargetAreas', () => {
  it('flags areas under target_pct, ignores na (required=0) and at/above-target', () => {
    const cells = [
      cell({ area_name: 'Tower 1', filed: 10, required: 24 }), // 42% < 90
      cell({ area_name: 'Tower 2', filed: 24, required: 24 }), // 100% ok
      cell({ area_name: 'Retail', filed: 0, required: 4 }),    // 0% < 90 (zero)
      cell({ area_name: 'Lobby', filed: 0, required: 0 }),     // na — skip
    ]
    const below = computeBelowTargetAreas(cells, 90)
    expect(below.map((b) => b.areaName)).toEqual(['Retail', 'Tower 1']) // worst pct first
    expect(below[0]).toMatchObject({ areaName: 'Retail', filed: 0, required: 4, pct: 0 })
  })
})

describe('decideShiftDigest', () => {
  it('fires when there are below-target areas OR new findings', () => {
    expect(decideShiftDigest(2, 0).fire).toBe(true)
    expect(decideShiftDigest(0, 3).fire).toBe(true)
  })
  it('does not fire when nothing to report', () => {
    expect(decideShiftDigest(0, 0).fire).toBe(false)
  })
})

describe('buildShiftDigestMessage', () => {
  it('summarizes below-target areas (truncated to 5) and finding count', () => {
    const below = [
      { areaName: 'Retail', filed: 0, required: 4, pct: 0 },
      { areaName: 'Tower 1', filed: 10, required: 24, pct: 42 },
    ]
    const { title, body } = buildShiftDigestMessage('Ayala North Exchange', 'DS', '2026-07-07', below, 5)
    expect(title).toContain('Ayala North Exchange')
    expect(title).toContain('DS')
    expect(body).toContain('Retail (0/4)')
    expect(body).toContain('2 area')
    expect(body).toContain('5 new finding')
  })
})

describe('digest cursor', () => {
  it('reads/writes a per-(det,shift) effDate map', () => {
    const c0 = readDigestCursor('{}')
    expect(c0['d1:DS']).toBeUndefined()
    const c1 = writeDigestCursor(c0, 'd1', 'DS', '2026-07-07')
    expect(readDigestCursor(JSON.stringify(c1))['d1:DS']).toBe('2026-07-07')
  })
  it('tolerates malformed cursor json', () => {
    expect(readDigestCursor('not json')).toEqual({})
  })
})
