import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'

// clearPermanentOutAssignments no longer revalidatePath; runClear is the one repaint.
// It deletes pair by pair, so a returned { ok:false } (W) or a rejection can follow deletes
// that already landed: both repaint x1. Success x1. Exactly one refresh per click.
const { clear, refresh, breadcrumb, toastMock } = vi.hoisted(() => ({
  clear: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ clearPermanentOutAssignments: clear }))
vi.mock('@/components/dashboard/anomalies/AnomalyListPage', () => ({
  AnomalyListPage: ({ items, renderRowAction, selectionToolbar }: {
    items: Array<{ id: string }>
    renderRowAction?: (i: { id: string }) => React.ReactNode
    selectionToolbar?: React.ReactNode
  }) => (
    <div>
      {selectionToolbar}
      {items.map((i) => <div key={i.id}>{renderRowAction?.(i)}</div>)}
    </div>
  ),
}))

import ClearAssignmentList from '../ClearAssignmentList'

const MSG = 'Clear failed — check your connection and try again. Some assignments may already be cleared.'
const rowClear = () => screen.getByRole('button', { name: 'Clear' })

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

function renderList() {
  render(
    <ClearAssignmentList
      title="t" filename="f" page={1} perPage={25} canClear
      items={[{ id: 'emp1:det1', name: 'Sup One', href: '/x', severity: 'warning' as never }]}
    />,
  )
}
async function clickClear() {
  fireEvent.click(rowClear())
  await waitFor(() => expect(clear).toHaveBeenCalledTimes(1))
  expect(clear).toHaveBeenCalledWith([{ employeeId: 'emp1', detachmentId: 'det1' }])
}
// Wait for the transition to settle (control re-enabled) before asserting a count.
const settled = () => waitFor(() => expect(rowClear()).toBeEnabled())

describe('ClearAssignmentList — one render per click', () => {
  it('success: toast + refresh x1', async () => {
    clear.mockResolvedValue({ ok: true, cleared: 1 })
    renderList()
    await clickClear()
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Cleared 1 stale assignment.'))
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { ok:false } after earlier deletes landed (W): error toast + refresh x1', async () => {
    clear.mockResolvedValue({ ok: false, error: 'Failed to clear assignment for emp9' })
    renderList()
    await clickClear()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Failed to clear assignment for emp9'))
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, control re-enabled', async () => {
    clear.mockRejectedValue(new Error('socket hang up'))
    renderList()
    await clickClear()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(MSG))
    expect(JSON.stringify(toastMock.error.mock.calls)).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'anomalies-permanent-out:clear')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects with the server unreachable: no refresh, connection toast, fixed failure text stays', async () => {
    ping.setReachable(false)
    clear.mockRejectedValue(new Error('socket hang up'))
    renderList()
    await clickClear()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(MSG))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(ping.pings()).toBe(1)
  })
})
