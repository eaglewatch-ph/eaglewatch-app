import { describe, it, expect } from 'vitest'
import {
  decideAccountingWaiting,
  buildAccountingWaitingMessage,
  sortOldestFirst,
  type AccountingWaitingRow,
} from '../accounting-waiting'

const row = (entryId: string, detachmentName: string, informedAt: string): AccountingWaitingRow => ({ entryId, detachmentName, informedAt })
const rows = [row('a', 'Store A', '2026-10-30'), row('b', 'Store B', '2026-10-20')]

describe('decideAccountingWaiting', () => {
  it('does not notify on an empty set', () => {
    expect(decideAccountingWaiting([])).toEqual({ fire: false, count: 0 })
  })
  it('notifies for a non-empty set', () => {
    expect(decideAccountingWaiting(rows)).toEqual({ fire: true, count: 2 })
  })
  it('still notifies when the same set is waiting again next week (no suppression)', () => {
    expect(decideAccountingWaiting(rows).fire).toBe(true)
    expect(decideAccountingWaiting([...rows]).fire).toBe(true)
  })
})

describe('sortOldestFirst', () => {
  it('orders by sent date then id without mutating the input', () => {
    const input = [row('z', 'Z', '2026-10-30'), row('b', 'B', '2026-10-20'), row('a', 'A', '2026-10-20')]
    expect(sortOldestFirst(input).map((r) => r.entryId)).toEqual(['a', 'b', 'z'])
    expect(input.map((r) => r.entryId)).toEqual(['z', 'b', 'a'])
  })
})

describe('buildAccountingWaitingMessage', () => {
  it('counts whole PHT days since sent, oldest first', () => {
    const { title, body } = buildAccountingWaitingMessage(rows, '2026-11-09')
    expect(title).toBe('2 IDOF lines waiting on Accounting')
    expect(body).toContain('Store B (20 days); Store A (10 days)')
    expect(body.indexOf('Store B')).toBeLessThan(body.indexOf('Store A'))
  })
  it('uses singular wording for one line and 1 day', () => {
    const { title, body } = buildAccountingWaitingMessage([row('a', 'Store A', '2026-11-08')], '2026-11-09')
    expect(title).toBe('1 IDOF line waiting on Accounting')
    expect(body).toContain('1 IDOF line has been')
    expect(body).toContain('Store A (1 day)')
    expect(body).toContain('Open the Waiting on Accounting tab of the IDOF Command Center')
  })
  it('lists only the 5 oldest and "+N more" for the rest', () => {
    const many = Array.from({ length: 8 }, (_, i) => row(`e${i}`, `Store ${i}`, `2026-10-${String(10 + i).padStart(2, '0')}`))
    const { title, body } = buildAccountingWaitingMessage([...many].reverse(), '2026-11-09')
    expect(title).toBe('8 IDOF lines waiting on Accounting')
    for (let i = 0; i < 5; i++) expect(body).toContain(`Store ${i} (`)
    expect(body).not.toContain('Store 5 (')
    expect(body).toContain('; +3 more')
  })
  it('honours a larger total than the fetched rows (row bound)', () => {
    const { title, body } = buildAccountingWaitingMessage(rows, '2026-11-09', 250)
    expect(title).toBe('250 IDOF lines waiting on Accounting')
    expect(body).toContain('+248 more')
  })
  it('says why the tab lists more rows when a line is stored in parts, and only then', () => {
    expect(buildAccountingWaitingMessage(rows, '2026-11-09', 2, 3).body).toContain(
      'follow up. The tab shows 3 rows because a line whose hours changed is listed once per part.',
    )
    expect(buildAccountingWaitingMessage(rows, '2026-11-09', 250, 250).body).toMatch(/to follow up\.$/)
  })
})
