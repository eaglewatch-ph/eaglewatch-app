import { describe, it, expect } from 'vitest'
import type { Row } from '@/lib/movements/types'
import { cardChips, cardFact, dateLines, hasNoRecord, isBulkSelectable, wasLine } from './row-display'
import type { PoolFigures } from '@/lib/demand/relievers'

const TODAY = '2026-11-27'
const base = {
  id: 'm1', movement_type: 'on_sick_leave', guard_id: 'g1', guard_name: 'G', guard_code: 'C', guard_position: 'SG',
  detachment_id: 'd1', detachment_name: 'D', effective_date: '2026-11-10', expected_return: '2026-11-29', notes: null,
  reviewer_notes: null, review_status: 'acknowledged', created_at: '', supervisor_name: '', reviewed_at: null, reviewer_name: null,
} as Row

describe('Out Guards row display', () => {
  it('shows the "Due back in 1–2 days" chip for 1 and 2 days out, not 3 (idea 5)', () => {
    expect(dateLines({ ...base, days_until_return: 2 }, TODAY).dueBack).toBe('Due back in 1–2 days')
    expect(dateLines({ ...base, days_until_return: 1 }, TODAY).dueBack).toBe('Due back in 1–2 days')
    expect(dateLines({ ...base, days_until_return: 3 }, TODAY).dueBack).toBeNull()
  })

  it('counts days out from the effective date and says so when no start date is recorded', () => {
    expect(dateLines(base, TODAY)).toMatchObject({ date: 'Nov 10, 2026', outFor: 'Out for 17 days' })
    expect(dateLines({ ...base, is_status_only: true, out_since: null }, TODAY)).toMatchObject({ date: '—', outFor: 'Start date not recorded' })
  })

  it('a status-only row with a report waiting for review is not bulk-selectable', () => {
    expect(isBulkSelectable({ ...base, is_status_only: true })).toBe(true)
    expect(isBulkSelectable({ ...base, is_status_only: true, pending_report: { id: 'r', review_status: 'pending', movement_type: 'on_sick_leave' } })).toBe(false)
  })

  it('shows the current status chip with a "Latest report" line when the report type is older', () => {
    expect(wasLine({ ...base, current_status: 'awol_notice_sent' })).toBe('Latest report: Sick Leave')
  })

  it('a stale awol_unverified report under a leave status says "Latest report", not "from <leave>" (#2626)', () => {
    const stale = { ...base, movement_type: 'awol_unverified', prior_status: 'on_vacation_leave', current_status: 'on_sick_leave' } as Row
    expect(wasLine(stale)).toBe('Latest report: AWOL (Unverified)')
    expect(wasLine({ ...stale, is_awol_unverified: true })).toBe('from Sick Leave')
  })

})

describe('phone card face: chips and the one fact line', () => {
  const T = '2026-11-29'
  const out = { ...base, effective_date: '2026-11-17', expected_return: '2026-11-25' } as Row

  it('Out Guards: out for N days, since the start date, then the one thing that changes what to do', () => {
    expect(cardFact({ ...out, days_overdue: 2 } as Row, 'out-guards', T)).toBe('Out for 12 days · since Nov 17, 2026 · 2 days overdue')
    const due = cardFact({ ...out, expected_return: T } as Row, 'out-guards', T)
    expect(due.endsWith(' · Due back today')).toBe(true)
    expect(due).not.toMatch(/overdue/)
    const lacking = { status: 'LACKING', lackingRelievers: 1, k: 5, requiredRegularWeek: 10 } as unknown as PoolFigures
    expect(cardFact({ ...out, relievers: lacking } as Row, 'out-guards', T)).toMatch(/ · lacking 1 reliever$/)
  })

  it('status-only Out Guards with no start date says so, and carries a "No record on file" chip', () => {
    const r = { ...base, id: '', is_status_only: true, out_since: null } as Row
    expect(cardFact(r, 'out-guards', T)).toBe('Start date not recorded')
    expect(cardChips(r, 'out-guards').map((c) => (c.kind === 'status' ? c.label : c.kind))).toEqual(['movement', 'No record on file'])
  })

  it('a New Guards employee with no report (placeholder acknowledged, id empty) is never shown as Acknowledged', () => {
    // Catches: an employee with no onboarding report shown as acknowledged (Codex P1-2).
    const r = { ...base, id: '', review_status: 'acknowledged', out_since: '2026-11-20' } as Row
    expect(hasNoRecord(r)).toBe(true)
    const labels = cardChips(r, 'new-guards').map((c) => (c.kind === 'status' ? c.label : ''))
    expect(labels).toContain('No record on file')
    expect(labels).not.toContain('Acknowledged')
    expect(cardChips({ ...r, pending_report: { id: 'p1', review_status: 'pending', movement_type: 'new_guard' } } as Row, 'new-guards').at(-1))
      .toMatchObject({ label: 'Report waiting for review' })
  })

  it('New Guards and Records fact lines', () => {
    expect(cardFact({ ...base, out_since: '2026-11-20' } as Row, 'new-guards', T)).toBe('In this stage 9 days · since Nov 20, 2026')
    expect(cardFact({ ...base, out_since: null } as Row, 'new-guards', T)).toBe('In this stage — start date not recorded')
    expect(cardFact({ ...base, effective_date: '2026-11-10', expected_return: '2026-11-14' } as Row, 'records', T)).toBe('Nov 10-14, 2026 (5 days)')
  })

  it('Records keeps the status pill as chip 2', () => {
    expect(cardChips({ ...base, review_status: 'acknowledged' } as Row, 'records').at(-1)).toMatchObject({ kind: 'status', label: 'Acknowledged' })
  })

  it('no row ever grows past two chips (a face that grows back to five pills)', () => {
    const rows = [
      base, { ...base, id: '', is_status_only: true }, { ...base, review_status: 'approved_back_to_duty' },
      { ...base, is_awol_unverified: true, duplicate_of: 'x', training_warning: 'gap', rbtd_is_discipline_case: true },
    ] as Row[]
    for (const r of rows) for (const tab of ['out-guards', 'new-guards', 'records'] as const) {
      expect(cardChips(r, tab).length).toBeLessThanOrEqual(2)
    }
  })
})
