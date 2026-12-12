import { describe, expect, it } from 'vitest'
import { deliveryLine, groupCopyRows, guardCopySentence, ledgerLine, primaryRow, scanReasonText, type LedgerEntry } from '../copy-view'
import type { CopyStatusRow } from '../copy-badges'

const row = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Juan Cruz', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det', document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI', record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'gen1', is_expired: false,
  soft_state: 'current', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null, promise_source: null,
  promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})

describe('groupCopyRows / primaryRow', () => {
  it('groups per guard x document with the pending lane first', () => {
    const g = groupCopyRows([row(), row({ lane: 'pending', submission_id: 's1' }), row({ doc_key: 'ape' })])
    expect(Object.keys(g).sort()).toEqual(['g1:ape', 'g1:nbi_clearance'])
    expect(g['g1:nbi_clearance'].map((r) => r.lane)).toEqual(['pending', 'current'])
    expect(primaryRow(g['g1:nbi_clearance'])?.lane).toBe('pending')
    expect(primaryRow(undefined)).toBeNull()
  })
  it('a cancelled pending lane is not the primary one', () => {
    const rows = [row({ lane: 'pending', submission_id: 's1', lane_state: 'cancelled' }), row()]
    expect(primaryRow(rows)?.lane).toBe('current')
  })
})

describe('guardCopySentence (the guard\'s own words)', () => {
  it('due in N days / due today / overdue N days', () => {
    expect(guardCopySentence(row({ deadline: 'due', due_date: '2026-11-11' }), '2026-11-09')).toBe('Your original is due Nov 11 · due in 2 days')
    expect(guardCopySentence(row({ deadline: 'due', due_date: '2026-11-10' }), '2026-11-09')).toContain('due in 1 day')
    expect(guardCopySentence(row({ deadline: 'due', due_date: '2026-11-09' }), '2026-11-09')).toContain('due today')
    expect(guardCopySentence(row({ deadline: 'overdue', due_date: '2026-11-06', overdue_days: 3 }), '2026-11-09')).toBe('Your original is due Nov 6 · overdue 3 days')
  })
  it('with the supervisor: names who and since when', () => {
    expect(guardCopySentence(row({ possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06', deadline: 'due', due_date: '2026-11-12' }), '2026-11-09'))
      .toBe('Your original is with Cruz since Nov 6')
  })
  it('nothing to say with HR, with no promise, or on a cancelled lane', () => {
    expect(guardCopySentence(row({ possession: 'with_hr' }), '2026-11-09')).toBeNull()
    expect(guardCopySentence(row(), '2026-11-09')).toBeNull()
    expect(guardCopySentence(row({ lane_state: 'cancelled', deadline: 'due', due_date: '2026-11-12' }), '2026-11-09')).toBeNull()
  })
})

describe('ledgerLine / deliveryLine / scanReasonText', () => {
  const e = (over: Partial<LedgerEntry>): LedgerEntry => ({
    id: 1, action: 'received', docKey: 'nbi_clearance', docLabel: 'NBI', lane: 'current', receivedOn: '2026-11-06', note: null, promiseKind: null,
    promisedBy: null, collectedOn: null, promiserRole: null, promiserName: null, recordedByName: 'Ana HR', createdAt: '2026-11-06T02:00:00Z',
    undone: false, carried: false, versionCheck: null, promiseId: null, ...over,
  })
  it('receipt, promise, collected, undone, pending lane, carried', () => {
    expect(ledgerLine(e({ note: 'via Cruz' }))).toBe('Received Nov 6, 2026 — via Cruz · by Ana HR · Nov 6, 2026')
    expect(ledgerLine(e({ action: 'promised', promiseKind: 'will_submit', promisedBy: '2026-11-20', promiserRole: 'guard', promiserName: 'Juan Cruz' })))
      .toBe('Due date set to Nov 20, 2026 (guard Juan Cruz) · by Ana HR · Nov 6, 2026')
    expect(ledgerLine(e({ action: 'promised', promiseKind: 'collected', promisedBy: '2026-11-13', collectedOn: '2026-11-06', promiserRole: 'supervisor', promiserName: 'Cruz', lane: 'pending', carried: true })))
      .toBe('Original collected Nov 6, 2026 (supervisor Cruz), to be handed to HR by Nov 13, 2026 · by Ana HR · Nov 6, 2026 · for the pending renewal · carried')
    expect(ledgerLine(e({ action: 'cleared' }))).toBe('Undone · by Ana HR · Nov 6, 2026')
  })
  it('delivery state for HR', () => {
    expect(deliveryLine({ promise_id: 'p', state: 'sent', sent_at: '2026-11-06T01:00:00Z', attempts: 1 })).toBe('Reminder sent Nov 6')
    expect(deliveryLine({ promise_id: 'p', state: 'failed', sent_at: null, attempts: 3 })).toBe('Email failed')
    expect(deliveryLine({ promise_id: 'p', state: 'pending', sent_at: null, attempts: 0 })).toBe('Reminder queued')
    expect(deliveryLine({ promise_id: 'p', state: 'suppressed', sent_at: null, attempts: 0 })).toBeNull()
    expect(deliveryLine(undefined)).toBeNull()
  })
  it('scan reasons read plainly', () => {
    expect(scanReasonText('renewal')).toBe('Replaced by a renewal')
    expect(scanReasonText('record_deleted')).toBe('Record deleted')
  })
})
