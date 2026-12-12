import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const softDeleteUirs = vi.fn()
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({
  softDeleteUirs: (...a: unknown[]) => softDeleteUirs(...a),
}))
vi.mock('../../actions', () => ({
  returnToPendingUirAction: vi.fn(), setUirStatusBulk: vi.fn(), reassignUirs: vi.fn(),
}))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh, replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir/approved',
  useSearchParams: () => new URLSearchParams(),
}))

import ApprovedUirDashboard from '../ApprovedUirDashboard'
import { returnToPendingUirAction } from '../../actions'
import { PING_URL } from '@/lib/ui/safe-refresh'

const row = (id: string) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  approved_at: '2026-10-02T03:00:00Z', risk_category: 'blue', incident_type: 'theft', store_id: 's1',
  store_name: 'Store 1', detachment_id: 'd1', detachment_name: 'Det 1', guard_id: 'g1', guard_name: 'Guard One',
  guard_code: 'G-1', who_text: null, what_text: null,
})
const ROWS = [row('a1'), row('a2'), row('a3')]

const renderIt = () => render(
  <ApprovedUirDashboard
    rows={ROWS} stores={[]} isAdmin isSuperAdmin canEdit sas={[]} storeToSaName={{}} detachmentToSaName={{}}
    totalApproved={3} riskCounts={{ blue: 3 }} trend={[]}
    filters={{ guard: '' }} page={1} pageSize={25} today="2026-10-06"
  />,
)
// Each row renders a card and a table checkbox; either one drives the same selection.
const tick = (ref: string) => fireEvent.click(screen.getAllByLabelText(`Select UIR ${ref}`)[0])
const openBulk = (...refs: string[]) => {
  renderIt()
  refs.forEach(tick)
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
}

const deleteTrigger = () => screen.getByRole('button', { name: 'Delete' })

beforeEach(() => {
  stubPing()
  softDeleteUirs.mockResolvedValue({ ok: true, count: 2 })
  window.confirm = vi.fn(() => true)
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('ApprovedUirDashboard bulk delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openBulk('A1', 'A2')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete 2 UIRs?')
    expect(dlg).toHaveTextContent('They move to Trash — a super-admin can restore them.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(softDeleteUirs).not.toHaveBeenCalled()
  })

  it('uses the singular for one UIR', async () => {
    openBulk('A1')
    expect(await dialog()).toHaveTextContent('Delete 1 UIR?')
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    openBulk('A1', 'A2')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(softDeleteUirs).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('Confirm sends exactly the ids counted in the title, once, clears the selection and toasts with View Trash + View audit log', async () => {
    openBulk('A1', 'A3')
    expect(await dialog()).toHaveTextContent('Delete 2 UIRs?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(softDeleteUirs).toHaveBeenCalledTimes(1)
    expect([...softDeleteUirs.mock.calls[0][0]].sort()).toEqual(['a1', 'a3'])
    const [msg, opts] = toast.success.mock.calls[0]
    expect(msg).toBe('2 moved to Trash.')
    expect(opts.action.label).toBe('View Trash')
    expect(opts.cancel.label).toBe('View audit log')
    opts.action.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/reports-trash?tab=uir')
    opts.cancel.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/audit-log?resource=guard_uir:')
    await waitFor(() => expect(screen.queryByText('2 selected')).toBeNull())
    // The action revalidates on success (h21): the response already re-renders the route, so no second render.
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call, copy does not change', async () => {
    const slow = deferred<unknown>()
    softDeleteUirs.mockReturnValue(slow.promise)
    openBulk('A1', 'A2')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    expect(await dialog()).toHaveTextContent('Delete 2 UIRs?')
    fireEvent.click(pending)
    expect(softDeleteUirs).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, count: 2 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error, closes, keeps the selection, and a retry works', async () => {
    softDeleteUirs.mockResolvedValueOnce({ ok: false, error: 'Super-admin only' })
    openBulk('A1', 'A2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Super-admin only'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    expect(softDeleteUirs).toHaveBeenCalledTimes(2)
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, keeps the selection, and a retry works', async () => {
    softDeleteUirs.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('A1', 'A2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'uir-approved:bulk-delete')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows, the fixed sentence and the selection stay', async () => {
    stubPing({ reachable: false })
    softDeleteUirs.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('A1', 'A2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    softDeleteUirs.mockRejectedValueOnce('boom')
    openBulk('A1')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, selection kept', async () => {
    softDeleteUirs.mockRejectedValueOnce(nextRedirect())
    openBulk('A1', 'A2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(softDeleteUirs).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('Escape in the open dialog closes it without clearing the page selection', async () => {
    openBulk('A1', 'A2')
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(softDeleteUirs).not.toHaveBeenCalled()
  })

  it('an Escape a dialog already consumed (defaultPrevented, dialog gone from the DOM) leaves the selection alone', async () => {
    // Real Radix: a document CAPTURE listener closes the dialog + preventDefault()s, and React
    // flushes the unmount before the window bubble listener runs — so no dialog is queryable.
    renderIt()
    tick('A1'); tick('A2')
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(document.querySelector('[role="alertdialog"], [role="dialog"]')).toBeNull()
    const consume = (e: KeyboardEvent) => e.preventDefault()
    document.addEventListener('keydown', consume, true)
    let notPrevented = true
    try {
      await act(async () => {
        notPrevented = fireEvent.keyDown(document.body, { key: 'Escape' })
      })
    } finally {
      document.removeEventListener('keydown', consume, true)
    }
    expect(notPrevented).toBe(false) // the capture listener really did consume it
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('Return to Pending stays disabled while the refresh probe is still in flight (the pending state spans the probe, not just the action)', async () => {
    const ping = deferred<{ ok: boolean; status: number }>()
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      if (String(input) === PING_URL) return ping.promise
      throw new TypeError('unexpected fetch')
    }))
    vi.mocked(returnToPendingUirAction).mockResolvedValue({})
    renderIt()
    fireEvent.click(screen.getAllByRole('button', { name: /Return to Pending/ })[0])
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Returned to Pending.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    for (const b of screen.getAllByRole('button', { name: /Return to Pending/ })) expect(b).toBeDisabled()
    ping.resolve({ ok: true, status: 204 })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => { for (const b of screen.getAllByRole('button', { name: /Return to Pending/ })) expect(b).not.toBeDisabled() })
  })
})
