import { describe, it, expect } from 'vitest'
import { pickGuardDutyStates, pickDutyWinner, anchoredWorkDatePHT } from './duty-state'

type SO = { guard_id: string; type: string; label?: string }

// Sound-offs are fed in ascending submitted_at order (as the page query returns
// them). `label` just makes it easy to assert which specific row won.
const so = (guard_id: string, type: string, label?: string): SO => ({ guard_id, type, label })

describe('pickGuardDutyStates', () => {
  it('keeps a start as the duty state when a stray day_off is filed AFTER it (mechanism 1)', () => {
    // The production bug: start 10:02, end 20:00, then day_off 20:05.
    const rows = [
      so('g1', 'start', 's'),
      so('g1', 'end', 'e'),
      so('g1', 'day_off', 'd'),
    ]
    const m = pickGuardDutyStates(rows)
    expect(m.get('g1')?.type).toBe('start')
    expect(m.get('g1')?.label).toBe('s')
  })

  it('flips to present when a day_off is filed FIRST and the guard then works (mechanism 2)', () => {
    const rows = [
      so('g1', 'day_off', 'd'),
      so('g1', 'start', 's'),
      so('g1', 'end', 'e'),
    ]
    expect(pickGuardDutyStates(rows).get('g1')?.type).toBe('start')
  })

  it('treats a guard with only a day_off as on day-off', () => {
    expect(pickGuardDutyStates([so('g1', 'day_off')]).get('g1')?.type).toBe('day_off')
  })

  it('an orphan end wins over a later day_off but is NOT an on-duty state (#8)', () => {
    // NS guard ended 06:00, then filed a rest-day day_off. The end (belonging to
    // yesterday) must shield against the day_off so the guard is not shown on
    // day-off — but an `end` winner is neither on the on-duty nor day-off list.
    const m = pickGuardDutyStates([so('g1', 'end', 'e'), so('g1', 'day_off', 'd')])
    expect(m.get('g1')?.type).toBe('end')
  })

  it('orphan end shields a day_off regardless of order', () => {
    const m = pickGuardDutyStates([so('g1', 'day_off', 'd'), so('g1', 'end', 'e')])
    expect(m.get('g1')?.type).toBe('end')
  })

  it('an orphan end alone yields an end winner (inert for on-duty/day-off tallies)', () => {
    expect(pickGuardDutyStates([so('g1', 'end')]).get('g1')?.type).toBe('end')
  })

  it('lets a later start win over an earlier start (re-deployment)', () => {
    const rows = [so('g1', 'start', 'first'), so('g1', 'start', 'second')]
    expect(pickGuardDutyStates(rows).get('g1')?.label).toBe('second')
  })

  it('handles multiple guards independently', () => {
    const rows = [
      so('g1', 'start'),
      so('g2', 'day_off'),
      so('g1', 'day_off'), // must not flip g1 off duty
    ]
    const m = pickGuardDutyStates(rows)
    expect(m.get('g1')?.type).toBe('start')
    expect(m.get('g2')?.type).toBe('day_off')
  })
})

describe('pickDutyWinner (shared precedence reducer)', () => {
  const ev = (type: string) => ({ type })
  it('empty list => null', () => {
    expect(pickDutyWinner([])).toBeNull()
  })
  it('start beats a later end and day_off', () => {
    expect(pickDutyWinner([ev('start'), ev('end'), ev('day_off')])?.type).toBe('start')
  })
  it('end beats day_off', () => {
    expect(pickDutyWinner([ev('end'), ev('day_off')])?.type).toBe('end')
    expect(pickDutyWinner([ev('day_off'), ev('end')])?.type).toBe('end')
  })
  it('day_off wins only with nothing worked', () => {
    expect(pickDutyWinner([ev('day_off')])?.type).toBe('day_off')
  })
})

describe('anchoredWorkDatePHT (mirrors SQL soundoff_work_date)', () => {
  // 2099-03-12T11:00Z = 2099-03-12 19:00 PHT ; 2099-03-12T22:00Z = 2099-03-13 06:00 PHT
  const nsStart = { type: 'start', submitted_at: '2099-03-12T11:00:00Z' }
  const nsEnd = { type: 'end', submitted_at: '2099-03-12T22:00:00Z' }

  it('a start anchors to its own PHT date', () => {
    expect(anchoredWorkDatePHT(nsStart, [nsStart])).toBe('2099-03-12')
  })

  it('an NS end anchors to the PHT date of the matching open start', () => {
    // The end filed at 06:00 PHT on 03-13 belongs to the shift that started
    // 03-12 — not to 03-13.
    expect(anchoredWorkDatePHT(nsEnd, [nsStart, nsEnd])).toBe('2099-03-12')
  })

  it('an orphan end (no matching start) falls back to its own PHT date', () => {
    const orphan = { type: 'end', submitted_at: '2099-03-14T01:00:00Z' } // 09:00 PHT 03-14
    expect(anchoredWorkDatePHT(orphan, [orphan])).toBe('2099-03-14')
  })

  it('an end whose start was already closed by an earlier end is treated as orphan', () => {
    const s = { type: 'start', submitted_at: '2099-03-12T02:00:00Z' }
    const e1 = { type: 'end', submitted_at: '2099-03-12T06:00:00Z' }
    const e2 = { type: 'end', submitted_at: '2099-03-12T09:00:00Z' } // 17:00 PHT 03-12
    expect(anchoredWorkDatePHT(e2, [s, e1, e2])).toBe('2099-03-12')
  })
})
