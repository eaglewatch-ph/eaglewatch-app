import { describe, it, expect } from 'vitest'
import { pickDutyWinner, anchoredWorkDatePHT } from './duty-state'

describe('pickDutyWinner (shared precedence reducer)', () => {
  // Sound-offs are fed in ascending submitted_at order. `label` says which specific row won.
  const ev = (type: string, label?: string) => ({ type, label })
  it('empty list => null', () => {
    expect(pickDutyWinner([])).toBeNull()
  })
  it('start beats a later end and day_off', () => {
    expect(pickDutyWinner([ev('start'), ev('end'), ev('day_off')])?.type).toBe('start')
  })
  it('flips to present when a day_off is filed FIRST and the guard then works (mechanism 2)', () => {
    expect(pickDutyWinner([ev('day_off'), ev('start'), ev('end')])?.type).toBe('start')
  })
  it('end beats day_off', () => {
    expect(pickDutyWinner([ev('end'), ev('day_off')])?.type).toBe('end')
    expect(pickDutyWinner([ev('day_off'), ev('end')])?.type).toBe('end')
  })
  it('an orphan end alone yields an end winner', () => {
    expect(pickDutyWinner([ev('end')])?.type).toBe('end')
  })
  it('lets a later start win over an earlier start (re-deployment)', () => {
    expect(pickDutyWinner([ev('start', 'first'), ev('start', 'second')])?.label).toBe('second')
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
