import { describe, it, expect } from 'vitest'
import { reanchoredCells, type StartEndRow } from '../edit-lock'

// Closed store D, last day E = 2026-10-05. S: Start on E. N: an End filed on E+1 that anchors to S (allowed by the served-on rule).
const row = (id: string, type: string, submitted_at: string, detachment_id: string | null = 'D'): StartEndRow => ({ id, type, submitted_at, detachment_id })
const S = row('S', 'start', '2026-10-05T04:00:00Z')
const N = row('N', 'end', '2026-10-06T04:00:00Z')

describe('reanchoredCells (issue #1951)', () => {
  it('deleting the Start re-anchors the End: it becomes an orphan on its own day (E+1) at D', () => {
    expect(reanchoredCells([S, N], S, 'delete')).toEqual([{ detachmentId: 'D', workDate: '2026-10-06' }])
  })
  it('turning the Start into an End re-anchors the later End too', () => {
    expect(reanchoredCells([S, N], S, { type: 'end' })).toEqual([{ detachmentId: 'D', workDate: '2026-10-06' }])
  })
  it('an edit that leaves the type alone, or a delete of an unrelated row, moves nothing', () => {
    expect(reanchoredCells([S, N], S, { type: 'start' })).toEqual([])
    expect(reanchoredCells([S, N], N, 'delete')).toEqual([])
    const other = row('X', 'start', '2026-10-01T04:00:00Z')
    expect(reanchoredCells([other, S, N], other, 'delete')).toEqual([])
  })
  it('a day-off turned into a Start captures the later End (the target is not in the start/end rows)', () => {
    const dayOff = row('Z', 'day_off', '2026-10-05T04:00:00Z')
    const e = row('E1', 'end', '2026-10-06T04:00:00Z')
    expect(reanchoredCells([e], dayOff, { type: 'start' })).toEqual([
      { detachmentId: 'D', workDate: '2026-10-05' }, { detachmentId: 'D', workDate: '2026-10-06' },
    ])
  })
})

describe('reanchoredCells — the candidate detachment of a type + store change in one save', () => {
  // Store A closed after 2026-10-05. S: a Start at A on its last day. T: an End at A on E+1 (anchors to S). L: a later End at open store B.
  const SA = row('SA', 'start', '2026-10-05T04:00:00Z', 'A')
  const T = row('T', 'end', '2026-10-06T04:00:00Z', 'A')
  const L = row('L', 'end', '2026-10-07T04:00:00Z', 'B')
  it('judges the Ends the changed row now anchors against the NEW store, not the one it is leaving', () => {
    // T becomes a Start at B in the same save: L now anchors to it (work date E+1), so L's cell is at B (open), never at the closed store A. L's
    // own date (E+2, where it sat as an orphan before) is rebuilt too (R4-F1), at B as well.
    expect(reanchoredCells([SA, T, L], T, { type: 'start', detachmentId: 'B' })).toEqual([
      { detachmentId: 'B', workDate: '2026-10-06' }, { detachmentId: 'B', workDate: '2026-10-07' },
    ])
  })
  it('without a candidate the row keeps its stored detachment (type-only edits unchanged)', () => {
    expect(reanchoredCells([SA, T, L], T, { type: 'start' })).toEqual([
      { detachmentId: 'B', workDate: '2026-10-06' }, { detachmentId: 'A', workDate: '2026-10-06' }, { detachmentId: 'B', workDate: '2026-10-07' },
    ])
  })
})
