import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'

// The guard's own Documents page: their own Soft / Hard badges, the "You promised ..." sentence, the "with <supervisor>" state and a
// view-only Previous scans list (no Remove).
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ submitMyDoc201Renewal: vi.fn(), loadMyRenewalAddress: vi.fn(), withdrawMyDoc201Renewal: vi.fn(), getMyRecordScanUrl: vi.fn(), getMySubmissionScanUrl: vi.fn() }))
vi.mock('@/lib/doc201/copy-actions', () => ({ getScanHistoryUrl: vi.fn(), purgeScanHistory: vi.fn() }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({ default: () => null }))

import MyDocumentsList, { type MyDocRow } from '../MyDocumentsList'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'

const copy = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Juan Cruz', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det', document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI', record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'gen1', is_expired: false,
  soft_state: 'current', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null, promise_source: null,
  promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})
const doc = (over: Partial<MyDocRow> = {}): MyDocRow => ({
  docKey: 'nbi_clearance', label: 'NBI clearance', expiry: '2027-03-01', state: 'ok', daysUntil: 100, hasRecordScan: true, pending: null, rejected: null, ...over,
})
const show = (rows: MyDocRow[]) => render(<MyDocumentsList rows={rows} employeeId="g1" employeeName="Juan Cruz" today="2026-11-09" />)

describe('MyDocumentsList: own copy status', () => {
  it('due in 2 days', () => {
    show([doc({ copy: [copy({ deadline: 'due', due_date: '2026-11-11', promiser_role: 'guard' })] })])
    const box = screen.getByTestId('my-copy-status')
    expect(within(box).getByTestId('soft-badge').textContent).toBe('Soft ✓')
    expect(within(box).getByTestId('hard-badge-current').textContent).toBe('Due Nov 11 (guard)')
    expect(box.textContent).toContain('Your original is due Nov 11 · due in 2 days')
  })
  it('overdue 3 days', () => {
    show([doc({ copy: [copy({ deadline: 'overdue', due_date: '2026-11-06', overdue_days: 3, promiser_role: 'guard' })] })])
    expect(screen.getByTestId('my-copy-status').textContent).toContain('Your original is due Nov 6 · overdue 3 days')
  })
  it('with the supervisor', () => {
    show([doc({ copy: [copy({ possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06' })] })])
    expect(screen.getByTestId('my-copy-status').textContent).toContain('Your original is with Cruz since Nov 6')
  })
  it('received by HR says nothing extra; no copy data renders nothing', () => {
    const { unmount } = show([doc({ copy: [copy({ possession: 'with_hr', hard_receipt_id: 1, hard_received_on: '2026-11-06' })] })])
    expect(screen.getByTestId('hard-badge-current').textContent).toBe('Hard ✓ Nov 6')
    expect(screen.getByTestId('my-copy-status').textContent).not.toContain('Your original is due')
    unmount()
    show([doc()])
    expect(screen.queryByTestId('my-copy-status')).toBeNull()
  })
  it('previous scans are view-only for the guard', () => {
    show([doc({ scans: [{ id: 1, docKey: 'nbi_clearance', docLabel: 'NBI', forExpiry: '2026-03-01', uploadedAt: null, supersededAt: '2026-11-06T02:00:00Z', uploadedByName: null, supersededByName: null, reason: 'renewal', purgedAt: null, purgePending: false }] })])
    expect(screen.getByText('Previous scans (1)')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'View' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })
})
