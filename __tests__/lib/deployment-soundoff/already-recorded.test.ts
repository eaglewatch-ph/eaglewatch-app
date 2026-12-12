import { describe, it, expect } from 'vitest'
import {
  arrivalRecordedBy,
  alreadyRecordedMessage,
  bulkArrivalSummary,
} from '@/lib/deployment-soundoff/already-recorded'

describe('arrivalRecordedBy', () => {
  it("is 'you' when the viewer recorded it, whatever the role", () => {
    expect(arrivalRecordedBy({ recorded_by: 'u1', recorded_by_role: 'supervisor' }, 'u1')).toBe('you')
  })
  it('maps supervisor / admin / guard for other viewers', () => {
    expect(arrivalRecordedBy({ recorded_by: 'u2', recorded_by_role: 'supervisor' }, 'u1')).toBe('supervisor')
    expect(arrivalRecordedBy({ recorded_by: 'u2', recorded_by_role: 'admin' }, 'u1')).toBe('admin')
    expect(arrivalRecordedBy({ recorded_by: 'u2', recorded_by_role: 'guard' }, 'u1')).toBe('guard')
  })
  it('defaults to guard for null role / null recorder', () => {
    expect(arrivalRecordedBy({ recorded_by: null, recorded_by_role: null }, 'u1')).toBe('guard')
  })
})

describe('alreadyRecordedMessage', () => {
  it('includes the PHT time and the by-label', () => {
    // 23:42 UTC on 29 Sep = 7:42 am PHT on 30 Sep
    const msg = alreadyRecordedMessage({ soundedOffAt: '2026-09-29T23:42:00.000Z', recordedBy: 'supervisor' })
    expect(msg).toMatch(/^Arrival already recorded on /)
    expect(msg).toContain('Sep 30, 2026')
    expect(msg).toMatch(/7:42\s?am/i)
    expect(msg.endsWith('by a supervisor.')).toBe(true)
  })
  it('words each recorder', () => {
    const t = '2026-09-29T23:42:00.000Z'
    expect(alreadyRecordedMessage({ soundedOffAt: t, recordedBy: 'you' })).toContain('by you.')
    expect(alreadyRecordedMessage({ soundedOffAt: t, recordedBy: 'guard' })).toContain('by the guard.')
    expect(alreadyRecordedMessage({ soundedOffAt: t, recordedBy: 'admin' })).toContain('by an admin.')
  })
  it('tolerates a bad date by dropping the time', () => {
    expect(alreadyRecordedMessage({ soundedOffAt: 'nonsense', recordedBy: 'guard' }))
      .toBe('Arrival already recorded by the guard.')
  })
})

describe('bulkArrivalSummary', () => {
  it('closes when everything was freshly recorded', () => {
    expect(bulkArrivalSummary({ recorded: 3, alreadyRecorded: 0, failed: 0, errors: [] })).toEqual({ close: true })
  })
  it('stays open with an info notice when some already had an arrival', () => {
    const s = bulkArrivalSummary({ recorded: 1, alreadyRecorded: 2, failed: 0, errors: [] })
    expect(s.close).toBe(false)
    expect(s).toMatchObject({ tone: 'info' })
    expect((s as { text: string }).text).toContain('Recorded 1.')
    expect((s as { text: string }).text).toContain('2 already had an arrival')
  })
  it('reports failures as an error including messages and the already count', () => {
    const s = bulkArrivalSummary({ recorded: 1, alreadyRecorded: 2, failed: 1, errors: ['Not active', 'Nope'] })
    expect(s).toMatchObject({ tone: 'error', close: false })
    const text = (s as { text: string }).text
    expect(text).toContain('1 failed')
    expect(text).toContain('Not active; Nope')
    expect(text).toContain('2 already had an arrival')
  })
  it('failure without errors or already has no dangling text', () => {
    const s = bulkArrivalSummary({ recorded: 0, alreadyRecorded: 0, failed: 2, errors: [] })
    expect((s as { text: string }).text).toBe('Recorded 0, 2 failed.')
  })
})
