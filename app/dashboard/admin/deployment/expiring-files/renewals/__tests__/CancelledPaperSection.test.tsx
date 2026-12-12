import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

// The Renewals-tab section for paper received against a rejected / withdrawn renewal: hidden when empty, one-click carry only when the
// guard has a newer pending submission for the same document.
const m = vi.hoisted(() => ({ refresh: vi.fn(), carry: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/doc201/copy-actions', () => ({ recordHardCopy: vi.fn() }))
vi.mock('@/lib/doc201/promise-actions', () => ({ undoPromiseRow: vi.fn(), resolvePromiseMismatch: vi.fn(), carryToResubmission: m.carry }))

import CancelledPaperSection from '../CancelledPaperSection'
import type { CancelledPaperRow } from '@/lib/doc201/copy-badges'

const row = (over: Partial<CancelledPaperRow> = {}): CancelledPaperRow => ({
  employee_id: 'g1', guard_name: 'Juan Cruz', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det', doc_key: 'nbi_clearance', doc_label: 'NBI Clearance',
  submission_id: 'old1', submission_status: 'rejected', decided_at: '2026-11-05T01:00:00Z', possession: 'with_hr', hard_receipt_id: 1, hard_received_on: '2026-11-04',
  hard_received_by_name: 'HR', promise_id: null, collected_by_name: null, collected_on: null, resubmission_id: null, already_carried: false, ...over,
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => { vi.resetAllMocks(); stubPing(); m.carry.mockResolvedValue({ ok: true, data: { carried: 1, materialised: 0 } }) })

describe('CancelledPaperSection', () => {
  it('renders nothing when no paper is waiting', () => {
    const { container } = render(<CancelledPaperSection rows={[]} />)
    expect(container.textContent).toBe('')
  })
  it('without a newer submission the row says to return the paper and offers no carry', () => {
    render(<CancelledPaperSection rows={[row()]} />)
    expect(screen.getByRole('heading', { name: /Paper received for a rejected or withdrawn renewal \(1\)/ })).toBeTruthy()
    expect(screen.getByText('Return the paper to the guard')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Carry/ })).toBeNull()
  })
  it('with a newer pending submission the one-click carry calls carryToResubmission(old, new)', async () => {
    render(<CancelledPaperSection rows={[row({ resubmission_id: 'new1' })]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Carry to the new submission' }))
    await waitFor(() => expect(m.carry).toHaveBeenCalledWith('old1', 'new1'))
  })
})
