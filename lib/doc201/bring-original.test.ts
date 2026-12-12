import { describe, expect, it } from 'vitest'
import { buildBringOriginalLines, hardCopyCsvLabel, softCopyCsvLabel } from './bring-original'
import type { CopyStatusRow } from './copy-badges'

const row = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Juan Cruz', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det One', document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI Clearance', record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'gen1', is_expired: false,
  soft_state: 'current', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null, promise_source: null,
  promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})
const TODAY = '2026-11-09'

describe('buildBringOriginalLines', () => {
  it('an unpromised missing original reads "Bring original" (amber)', () => {
    const [l] = buildBringOriginalLines([row()], TODAY)
    expect(l).toMatchObject({ label: 'NBI', text: 'Bring original', tone: 'amber', deadline: 'none', possession: 'with_guard' })
  })
  it('a promise shows its date, and judges lateness against the page day (red, N days late)', () => {
    const due = buildBringOriginalLines([row({ promised_by: '2026-11-12', deadline: 'due', promiser_role: 'guard', promiser_name: 'Juan Cruz' })], TODAY)[0]
    expect(due).toMatchObject({ text: 'Bring original — due Nov 12', tone: 'amber', deadline: 'due', promiserRole: 'guard' })
    const late = buildBringOriginalLines([row({ promised_by: '2026-11-06', deadline: 'due' })], TODAY)[0]
    expect(late).toMatchObject({ text: 'Bring original — due Nov 6, 3d late', tone: 'red', deadline: 'overdue', overdueDays: 3 })
  })
  it('the promised day itself is not late', () => {
    expect(buildBringOriginalLines([row({ promised_by: TODAY })], TODAY)[0]).toMatchObject({ deadline: 'due', tone: 'amber' })
  })
  it('a supervisor-held original says who holds it and to deliver it to HR; never an overdue promise', () => {
    const [l] = buildBringOriginalLines([row({ possession: 'with_supervisor', collected_by_name: 'Ana Sup', collected_on: '2026-11-08', promised_by: '2026-10-01' })], TODAY)
    expect(l.text).toBe('Original with Ana Sup since Nov 8 — deliver to HR')
    expect(l).toMatchObject({ possession: 'with_supervisor', deadline: 'none', tone: 'amber', heldBy: 'Ana Sup' })
  })
  it('skips received originals, cancelled lanes and a current lane with no document on file', () => {
    const out = buildBringOriginalLines([
      row({ hard_receipt_id: 5, possession: 'with_hr' }),
      row({ employee_id: 'g2', lane_state: 'cancelled' }),
      row({ employee_id: 'g3', record_id: null }),
    ], TODAY)
    expect(out).toEqual([])
  })
  it('a pending-lane row wins over the current lane of the same document', () => {
    const out = buildBringOriginalLines([row(), row({ lane: 'pending', submission_id: 's1', record_id: null })], TODAY)
    expect(out).toHaveLength(1)
    expect(out[0].renewalPending).toBe(true)
  })
  it('orders a guard overdue first', () => {
    const out = buildBringOriginalLines([
      row({ doc_key: 'drug_test', promised_by: '2026-11-20' }),
      row({ doc_key: 'nbi_clearance' }),
      row({ doc_key: 'psa_birth_certificate', promised_by: '2026-11-01' }),
      row({ employee_id: 'g0', guard_name: 'Ana Abad', doc_key: 'nbi_clearance' }),
    ], TODAY)
    expect(out.map((l) => `${l.guardName}:${l.docKey}`)).toEqual(['Ana Abad:nbi_clearance', 'Juan Cruz:psa_birth_certificate', 'Juan Cruz:nbi_clearance', 'Juan Cruz:drug_test'])
  })
})

describe('csv labels', () => {
  it('hard copy', () => {
    expect(hardCopyCsvLabel(row())).toBe('Missing')
    expect(hardCopyCsvLabel(row({ record_id: null }))).toBe('')
    expect(hardCopyCsvLabel(row({ hard_receipt_id: 3, possession: 'with_hr', hard_received_on: '2026-11-04' }))).toBe('Received Nov 4')
    expect(hardCopyCsvLabel(row({ promised_by: '2026-11-12', deadline: 'due' }))).toBe('Due Nov 12')
    expect(hardCopyCsvLabel(row({ promised_by: '2026-11-01', deadline: 'overdue' }))).toBe('Past due date (Nov 1)')
    expect(hardCopyCsvLabel(row({ possession: 'with_supervisor', collected_by_name: 'Ana' }))).toBe('With Ana')
  })
  it('soft copy', () => {
    expect(softCopyCsvLabel(row())).toBe('Current scan')
    expect(softCopyCsvLabel(row({ soft_state: 'old' }))).toBe('Old scan')
    expect(softCopyCsvLabel(row({ soft_state: 'none' }))).toBe('Missing')
    expect(softCopyCsvLabel(row({ record_id: null }))).toBe('')
  })
})
