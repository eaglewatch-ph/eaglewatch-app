import { describe, expect, it } from 'vitest'
import { copyBadges, hardBadge, overdueDays, softBadge, type CopyStatusRow } from '@/lib/doc201/copy-badges'

const base: CopyStatusRow = {
  employee_id: 'e1', guard_name: 'Dela Cruz', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det', document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI', record_id: 'r1', issue_date: null, expiry_date: '2027-01-01', generation: 'g1', is_expired: false,
  soft_state: 'current', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null,
  promise_source: null, promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null,
  collected_by_name: null, collected_on: null, promise_version_check: null,
}
const row = (o: Partial<CopyStatusRow>): CopyStatusRow => ({ ...base, ...o })
const TODAY = '2026-11-09'

describe('softBadge', () => {
  it.each([
    ['current', 'Soft ✓', 'ok'],
    ['old', 'Soft: old scan', 'warn'],
    ['unverified', 'Soft: unverified', 'warn'],
    ['none', 'Soft —', 'bad'],
    ['pending', 'Soft: awaiting approval', 'muted'],
  ] as const)('%s -> %s', (state, label, tone) => {
    expect(softBadge(row({ soft_state: state }))).toEqual({ state, label, tone })
  })
})

describe('hardBadge', () => {
  it('received: date, no deadline text even when a stale promise is around', () => {
    const b = hardBadge(row({ possession: 'with_hr', hard_receipt_id: 3, hard_received_on: '2026-11-12' }), TODAY)
    expect(b.label).toBe('Hard ✓ Nov 12')
    expect(b.tone).toBe('ok')
  })
  it('missing: no promise, no receipt', () => {
    expect(hardBadge(row({}), TODAY)).toMatchObject({ label: 'Hard missing', tone: 'bad', mismatch: false, staleReceipt: false })
  })
  it('a receipt for an older version is flagged on the missing badge', () => {
    expect(hardBadge(row({ hard_stale: true }), TODAY)).toMatchObject({ label: 'Hard missing', staleReceipt: true })
  })
  it.each([['guard', '(guard)'], ['supervisor', '(supervisor)'], ['hr', '(HR)']] as const)('promised by a %s', (role, word) => {
    expect(hardBadge(row({ deadline: 'due', due_date: '2026-11-20', promiser_role: role }), TODAY).label).toBe(`Due Nov 20 ${word}`)
  })
  it('due today is still "Due", never overdue (PHT edge: the day itself)', () => {
    expect(hardBadge(row({ deadline: 'due', due_date: TODAY, promiser_role: 'guard' }), TODAY).label).toBe('Due Nov 9 (guard)')
  })
  it('overdue: plural and singular day counts from the row', () => {
    expect(hardBadge(row({ deadline: 'overdue', due_date: '2026-11-06', overdue_days: 3, promiser_role: 'guard' }), TODAY).label).toBe('Overdue 3 days (guard)')
    expect(hardBadge(row({ deadline: 'overdue', due_date: '2026-11-08', overdue_days: 1, promiser_role: 'guard' }), TODAY).label).toBe('Overdue 1 day (guard)')
  })
  it('overdue without the row count derives it from the due date and the caller PHT today (month edge)', () => {
    expect(overdueDays({ overdue_days: null, due_date: '2026-10-30' }, '2026-11-02')).toBe(3)
    expect(overdueDays({ overdue_days: null, due_date: '2026-11-09' }, '2026-11-09')).toBe(0)
    expect(overdueDays({ overdue_days: null, due_date: null }, TODAY)).toBe(0)
    expect(hardBadge(row({ deadline: 'overdue', due_date: '2026-10-30', promiser_role: 'supervisor' }), '2026-11-02').label).toBe('Overdue 3 days (supervisor)')
  })
  it('with a supervisor: since, then the deadline', () => {
    const w = { possession: 'with_supervisor' as const, collected_by_name: 'Cruz', collected_on: '2026-11-06' }
    expect(hardBadge(row({ ...w, deadline: 'overdue', due_date: '2026-11-06', overdue_days: 3 }), TODAY)).toMatchObject({ label: 'With Cruz since Nov 6 · overdue 3 days', tone: 'bad' })
    expect(hardBadge(row({ ...w, deadline: 'due', due_date: '2026-11-12' }), TODAY)).toMatchObject({ label: 'With Cruz since Nov 6 · due Nov 12', tone: 'warn' })
    expect(hardBadge(row({ ...w, deadline: 'none' }), TODAY).label).toBe('With Cruz since Nov 6')
    expect(hardBadge(row({ possession: 'with_supervisor', deadline: 'none' }), TODAY).label).toBe('With supervisor')
  })
  it('the pending lane reads "· awaiting approval" on every possession', () => {
    const p = { lane: 'pending' as const, submission_id: 's1' }
    expect(hardBadge(row({ ...p }), TODAY).label).toBe('Hard missing · awaiting approval')
    expect(hardBadge(row({ ...p, possession: 'with_hr', hard_receipt_id: 1, hard_received_on: '2026-11-06' }), TODAY).label).toBe('Hard ✓ Nov 6 · awaiting approval')
    expect(hardBadge(row({ ...p, deadline: 'due', due_date: '2026-11-20', promiser_role: 'guard' }), TODAY).label).toBe('Due Nov 20 (guard) · awaiting approval')
    expect(hardBadge(row({ ...p, possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06' }), TODAY).label).toBe('With Cruz since Nov 6 · awaiting approval')
  })
  it('a mismatch promise carries the flag (HR Keep / Cancel) without changing the text', () => {
    const b = hardBadge(row({ deadline: 'due', due_date: '2026-11-20', promiser_role: 'guard', promise_version_check: 'mismatch' }), TODAY)
    expect(b.mismatch).toBe(true)
    expect(b.label).toBe('Due Nov 20 (guard)')
  })
  it('a cancelled lane is not an active commitment', () => {
    expect(hardBadge(row({ lane_state: 'cancelled', deadline: 'overdue', overdue_days: 3 }), TODAY)).toMatchObject({ label: 'Cancelled — renewal not accepted', tone: 'muted' })
  })
  it('copyBadges pairs the two', () => {
    expect(copyBadges(row({ soft_state: 'old' }), TODAY)).toMatchObject({ soft: { label: 'Soft: old scan' }, hard: { label: 'Hard missing' } })
  })
})
