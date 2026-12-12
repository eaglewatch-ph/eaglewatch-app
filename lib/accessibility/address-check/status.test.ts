import { describe, it, expect } from 'vitest'
import { checkStatusLabel, isOverdue, type CheckLabelRow } from './status'

const LIVE = '2026-12-10T00:00:00.000Z'
const DAY = 24 * 60 * 60 * 1000
const at = (iso: string) => Date.parse(iso)

// isOverdue is the twin of SQL _aac_overdue. A wrong boundary here would label an update "Unconfirmed > 7 days" while HR's Needs-check list
// (which uses the SQL rule) does not list it, or the reverse.
describe('isOverdue', () => {
  it('is never overdue before the go-live exists (the clock has not started)', () => {
    expect(isOverdue('2026-01-01T00:00:00.000Z', null, at('2027-01-01T00:00:00.000Z'))).toBe(false)
  })

  it('counts a pre-launch submission from the go-live, not from when it was sent', () => {
    expect(isOverdue('2026-11-01T00:00:00.000Z', LIVE, at(LIVE) + 7 * DAY - 1)).toBe(false)
    expect(isOverdue('2026-11-01T00:00:00.000Z', LIVE, at(LIVE) + 7 * DAY)).toBe(true)
  })

  it('exactly 7 days is overdue; 7 days less one millisecond is not', () => {
    const sub = '2026-12-12T03:00:00.000Z'
    expect(isOverdue(sub, LIVE, at(sub) + 7 * DAY)).toBe(true)
    expect(isOverdue(sub, LIVE, at(sub) + 7 * DAY - 1)).toBe(false)
  })

  it('an update at 23:59 PHT and one at 00:01 PHT the next day are 2 minutes apart, not a calendar day', () => {
    // 23:59 PHT 2026-12-12 = 15:59Z; 00:01 PHT 2026-12-13 = 16:01Z.
    const late = '2026-12-12T15:59:00.000Z'
    const early = '2026-12-12T16:01:00.000Z'
    const now = at('2026-12-19T16:00:00.000Z') // 00:00 PHT, 7 days after the first minus 1 minute
    expect(isOverdue(late, LIVE, now)).toBe(true)
    expect(isOverdue(early, LIVE, now)).toBe(false)
  })
})

describe('checkStatusLabel', () => {
  const row = (p: Partial<CheckLabelRow>): CheckLabelRow => ({ status: 'waiting', submittedAt: '2026-12-12T00:00:00.000Z', decidedByName: null, howChecked: null, ...p })

  it('shows "—" for an update with no check (filed before the check started)', () => {
    expect(checkStatusLabel(null, LIVE, Date.now())).toBe('—')
  })

  it('waiting turns into "Unconfirmed > 7 days" with the same boundary as isOverdue', () => {
    const r = row({})
    expect(checkStatusLabel(r, LIVE, at(r.submittedAt) + 7 * DAY - 1)).toBe('Waiting')
    expect(checkStatusLabel(r, LIVE, at(r.submittedAt) + 7 * DAY)).toBe('Unconfirmed > 7 days')
  })

  it('only a waiting check can be overdue: an old confirmed one stays Confirmed', () => {
    const r = row({ status: 'confirmed', decidedByName: 'Santos, Rey', howChecked: 'knows_area' })
    expect(checkStatusLabel(r, LIVE, at(r.submittedAt) + 30 * DAY)).toBe('Confirmed by Santos, Rey · Knows where they live')
  })

  it('names every other status in plain words', () => {
    const now = at('2026-12-13T00:00:00.000Z')
    expect(checkStatusLabel(row({ status: 'flagged' }), LIVE, now)).toBe('Flagged')
    expect(checkStatusLabel(row({ status: 'carried' }), LIVE, now)).toBe('Carried')
    expect(checkStatusLabel(row({ status: 'superseded' }), LIVE, now)).toBe('Superseded')
    expect(checkStatusLabel(row({ status: 'hr_ruled' }), LIVE, now)).toBe('HR ruled')
    expect(checkStatusLabel(row({ status: 'case_open' }), LIVE, now)).toBe('Case open')
    expect(checkStatusLabel(row({ status: 'confirmed' }), LIVE, now)).toBe('Confirmed')
  })
})
