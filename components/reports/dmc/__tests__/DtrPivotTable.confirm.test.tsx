import type { ComponentProps } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/dmc',
  useSearchParams: () => new URLSearchParams(),
}))
const removeAddedGuard = vi.fn()
vi.mock('@/lib/dmc-add-guard', () => ({ removeAddedGuard: (...a: unknown[]) => removeAddedGuard(...a) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
// The ONE uncertain sentence: the handler shows it on a rejection, the action returns it on an uncertain write.
const REJECTED = 'Remove failed — check your connection and try again. It may already be removed.'
vi.mock('@/components/reports/AddGuardToDmcModal', () => ({ default: () => null }))
// The cell-edit modal is stubbed to a marker: a leaked click on the × would open it.
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({ default: () => <div data-testid="soundoff-card" /> }))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({ default: () => <div data-testid="edit-modal" /> }))

import DtrPivotTable from '../DtrPivotTable'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const guard = (id: string, name: string, addedId: string | null) => ({
  guardId: id, guardName: name, days: {}, totalHours: 0, manuallyAdded: addedId !== null, dmcAddedGuardId: addedId ?? undefined,
})
const props = {
  detachmentBlocks: [{
    detachmentId: 'det-1', detachmentName: 'Branch A',
    guards: [guard('g-1', 'Maria Santos', 'added-1'), guard('g-2', 'Pedro Cruz', 'added-2'), guard('g-3', 'Ana Reyes', null)],
    totalHours: 0, authByDate: {}, primarySa: null, clientGuardPool: [],
  }],
  dates: ['2026-06-01', '2026-06-02'],
  periodStart: '2026-06-01', periodEnd: '2026-06-15', payrollPeriods: [],
  stats: { totalGuards: 3, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 0, needsAttentionCount: 0, editedCount: 0 },
  confirmedDetachmentIds: [], saOptions: [], currentSaFilter: null, isAdmin: true,
  currentStatusFilter: '', currentSearch: '', revalidatePath: '/dashboard/reports/dmc',
  viewer: { userId: 'u1', isAdmin: true, saDetachmentIds: [] },
  soundoffSurface: 'reports-sa' as const,
  // The page passes the detachments the viewer may edit the roster of (an admin: all); the × is drawn only there.
  rosterEditableDetachmentIds: ['det-1'],
}
const renderIt = () => render(<DtrPivotTable {...(props as unknown as ComponentProps<typeof DtrPivotTable>)} />)
const removeButtons = () => screen.getAllByTitle('Remove from DMC')
const openFor = (i: number) => { renderIt(); fireEvent.click(removeButtons()[i]) }

beforeEach(() => {
  stubPing()
  removeAddedGuard.mockResolvedValue({ success: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('DtrPivotTable remove-guard confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openFor(0)
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Remove Maria Santos from this DMC?')
    expect(dlg).toHaveTextContent('Any hours already saved will stay.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(removeAddedGuard).not.toHaveBeenCalled()
  })

  it('clicking × does not bubble to ancestors, so a cell/row click handler never fires', async () => {
    const outer = vi.fn()
    render(<div onClick={outer}><DtrPivotTable {...(props as unknown as ComponentProps<typeof DtrPivotTable>)} /></div>)
    fireEvent.click(removeButtons()[0])
    await dialog()
    expect(outer).not.toHaveBeenCalled()
    expect(screen.queryByTestId('edit-modal')).toBeNull()
    expect(screen.queryByTestId('soundoff-card')).toBeNull()
  })

  it('Cancel runs nothing and leaves the pivot as it was', async () => {
    openFor(0)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(removeAddedGuard).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Escape closes the confirm and runs nothing', async () => {
    openFor(0)
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(removeAddedGuard).not.toHaveBeenCalled()
  })

  it('Confirm removes the CLICKED guard (second row) once, toasts by name, and refreshes once', async () => {
    openFor(1)
    expect(await dialog()).toHaveTextContent('Remove Pedro Cruz from this DMC?')
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Pedro Cruz removed from this DMC'))
    expect(removeAddedGuard).toHaveBeenCalledTimes(1)
    expect(removeAddedGuard).toHaveBeenCalledWith('added-2')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('only manually added guards get a × (the third guard has none)', () => {
    renderIt()
    expect(removeButtons()).toHaveLength(2)
  })

  it('stays pending on a slow server: label, disabled buttons, no second call, no toast', async () => {
    const slow = deferred<unknown>()
    removeAddedGuard.mockReturnValue(slow.promise)
    openFor(0)
    fireEvent.click(await dialogBtn('Remove'))
    const pending = await dialogBtn('Removing…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(within(screen.getByRole('alertdialog')).getByText('Remove Maria Santos from this DMC?')).toBeInTheDocument()
    expect(removeAddedGuard).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ success: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Maria Santos removed from this DMC'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned error toasts it, keeps the inline pill, closes, does not refresh, and a retry works', async () => {
    removeAddedGuard.mockResolvedValueOnce({ error: 'Payroll period is closed — cannot remove a guard from a locked DMC.' })
    openFor(0)
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Payroll period is closed — cannot remove a guard from a locked DMC.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Error: Payroll period is closed — cannot remove a guard from a locked DMC.')).toBeInTheDocument()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()

    await clickWhenEnabled(() => removeButtons()[0])
    await clickWhenEnabled(confirmBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Maria Santos removed from this DMC'))
    expect(removeAddedGuard).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected call with the server unreachable (h34): fixed text stays, no router.refresh, the connection toast shows', async () => {
    stubPing({ reachable: false })
    removeAddedGuard.mockRejectedValueOnce(new Error('Failed to fetch'))
    openFor(0)
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(REJECTED)
    expect(screen.queryByText('Failed to fetch')).toBeNull()
  })

  it.each([
    ['an Error with a message', new Error('Failed to fetch')],
    ['a non-Error rejection', 'boom'],
    ['an Error with no message', new Error('')],
  ])('a rejected call (%s): fixed text, raw text absent, breadcrumb, ONE refresh, dialog closed, retry works', async (_n, rejection) => {
    removeAddedGuard.mockRejectedValueOnce(rejection)
    openFor(0)
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(removeAddedGuard).toHaveBeenCalledWith('added-1')
    expect(toast.error).toHaveBeenCalledTimes(1)
    const raw = typeof rejection === 'string' ? rejection : rejection.message
    if (raw) {
      expect(toast.error).not.toHaveBeenCalledWith(raw)
      expect(screen.queryByText(raw)).toBeNull()
    }
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dmc:remove-added-guard')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()

    await clickWhenEnabled(() => removeButtons()[0])
    await clickWhenEnabled(confirmBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Maria Santos removed from this DMC'))
    expect(removeAddedGuard).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(2) // the rejection's repaint + the retry's success repaint (this action does not revalidate)
  })

  it('a RETURNED uncertain error (the delete may have landed, response lost): server text shown inline + toast, ONE refresh, no breadcrumb, retry works', async () => {
    removeAddedGuard.mockResolvedValueOnce({ error: REJECTED, uncertain: true })
    openFor(0)
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText(`Error: ${REJECTED}`)).toBeInTheDocument()
    expect(refresh).toHaveBeenCalledTimes(1)       // no revalidate ran, so the client repaints exactly once
    expect(breadcrumb).not.toHaveBeenCalled()      // a returned error is not a rejection; the server left its own breadcrumb
    expect(toast.success).not.toHaveBeenCalled()

    await clickWhenEnabled(() => removeButtons()[0])
    await clickWhenEnabled(confirmBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Maria Santos removed from this DMC'))
    expect(removeAddedGuard).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the confirm', async () => {
    removeAddedGuard.mockRejectedValueOnce(nextRedirect())
    openFor(0)
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(removeAddedGuard).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})
