import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import RecordCopyCell from '../RecordCopyCell'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'

const row = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Juan', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det', document_type_id: 't1', doc_key: 'nbi_clearance', doc_label: 'NBI',
  record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'g', is_expired: false, soft_state: 'current', hard_receipt_id: null, hard_received_on: null,
  hard_received_by: null, hard_received_by_name: null, hard_note: null, hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard',
  deadline: 'none', due_date: null, overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null,
  promise_source: null, promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})

describe('RecordCopyCell', () => {
  it('a dash when the record has no projection row (never a false "missing")', () => {
    render(<RecordCopyCell row={null} today="2026-11-09" />)
    expect(screen.getByLabelText('No copy information')).toBeTruthy()
    expect(screen.queryByTestId('hard-badge-current')).toBeNull()
  })
  it('the hard badge of the record', () => {
    render(<RecordCopyCell row={row()} today="2026-11-09" />)
    expect(screen.getByTestId('hard-badge-current').textContent).toBe('Hard missing')
  })
})
