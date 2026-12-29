import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'

const { sendDc, requestIdof, toggleBulk, refresh, breadcrumb } = vi.hoisted(() => ({
  sendDc: vi.fn(), requestIdof: vi.fn(), toggleBulk: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))

vi.mock('../dar-dashboard-actions', () => ({
  bulkSendDcReminder: (...a: unknown[]) => sendDc(...a),
  bulkRequestIdofReview: (...a: unknown[]) => requestIdof(...a),
}))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/dar-enrollment-action', () => ({
  toggleDarEnrollmentBulk: (...a: unknown[]) => toggleBulk(...a),
}))
// Heavy children are stubbed; the bulk bar + the three confirm dialogs are the real thing.
vi.mock('../DarFilters', () => ({ DarFilters: () => null }))
vi.mock('../DarHeroStats', () => ({ DarHeroStats: () => null }))
vi.mock('../DarReadinessBanner', () => ({ DarReadinessBanner: () => null }))
vi.mock('../DarComplianceBand', () => ({ DarComplianceBand: () => null }))
vi.mock('../DarAuditDrawer', () => ({ DarAuditDrawer: () => null }))
vi.mock('../BulkGrantCoverageDialog', () => ({ BulkGrantCoverageDialog: () => null }))
vi.mock('../DarDashboardRealtime', () => ({ DarDashboardRealtime: () => null }))
vi.mock('../DarColumnToggles', () => ({ DarColumnToggles: () => null }))
vi.mock('@/components/ui/ViewToggle', () => ({ default: () => null }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))
vi.mock('@/lib/use-card-columns', () => ({ useCardColumns: () => [3, vi.fn()] }))
vi.mock('../DarDashboardTable', () => ({
  DarDashboardTable: ({ rows, selected, onToggleOne }: {
    rows: { detachment_id: string }[]; selected: Set<string>; onToggleOne: (id: string) => void
  }) => (
    <div>
      {rows.map(r => (
        <label key={r.detachment_id}>
          <input type="checkbox" aria-label={`select ${r.detachment_id}`} checked={selected.has(r.detachment_id)} onChange={() => onToggleOne(r.detachment_id)} />
        </label>
      ))}
    </div>
  ),
}))

import { DarDashboardClient } from '../DarDashboardClient'

const row = (id: string, enrolled: boolean) => ({ detachment_id: id, detachment_name: `Det ${id}`, is_dar_enabled: enrolled })
const DATE = '2026-10-01'
const filters = { date: DATE } as never
const ui = (rows: ReturnType<typeof row>[], over: { canEdit?: boolean; canEditClients?: boolean } = {}) => (
  <DarDashboardClient rows={rows as never} initialFilters={filters} canEdit={over.canEdit ?? true} canEditClients={over.canEditClients ?? true} today={DATE} />
)
const pick = (...ids: string[]) => { for (const id of ids) fireEvent.click(screen.getByLabelText(`select ${id}`)) }
const selectedBadge = (n: number) => screen.queryByText(`${n} selected`)
const barBtn = (name: string) => screen.getByRole('button', { name })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  sendDc.mockResolvedValue({ ok: true, count: 2 })
  requestIdof.mockResolvedValue({ ok: true, count: 2 })
  toggleBulk.mockResolvedValue({ ok: true, count: 2, already: 0, noPosts: 0 })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers() })

// #22 and #23 are the same shape over two actions.
describe.each([
  {
    name: 'Send DC reminder', trigger: 'Send DC reminder', confirmLabel: 'Send', pendingLabel: 'Sending…',
    title: (n: number) => `Send DC reminder to ${n} detachment(s)?`, action: sendDc,
    done: (n: number) => `✓ Sent ${n} reminder(s)`,
    rejected: 'Error: Send reminders failed — check your connection and try again. It may already be sent.', crumb: 'dar-dashboard:bulk-send-dc-reminder',
  },
  {
    name: 'Request IDOF review', trigger: 'Request IDOF review', confirmLabel: 'Request', pendingLabel: 'Requesting…',
    title: (n: number) => `Request IDOF review for ${n} detachment(s)?`, action: requestIdof,
    done: (n: number) => `✓ Requested ${n} IDOF review(s)`,
    rejected: 'Error: Request review failed — check your connection and try again. It may already be requested.', crumb: 'dar-dashboard:bulk-request-idof-review',
  },
])('DarDashboardClient "$name" confirmation', (c) => {
  const open = (ids: string[] = ['a', 'b']) => {
    render(ui([row('a', true), row('b', true), row('c', true)]))
    pick(...ids)
    fireEvent.click(barBtn(c.trigger))
  }

  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    open()
    expect(await dialog()).toHaveTextContent(c.title(2))
    expect(await dialogBtn(c.confirmLabel)).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(c.action).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    open()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(c.action).not.toHaveBeenCalled()
    expect(selectedBadge(2)).toBeInTheDocument()
  })

  it('Confirm sends exactly the ids counted in the title once, shows the page toast and clears the selection', async () => {
    open(['a', 'c'])
    expect(await dialog()).toHaveTextContent(c.title(2))
    fireEvent.click(await dialogBtn(c.confirmLabel))
    expect(await screen.findByText(c.done(2))).toBeInTheDocument()
    expect(c.action).toHaveBeenCalledTimes(1)
    expect(c.action).toHaveBeenCalledWith(['a', 'c'], DATE)
    expect(selectedBadge(2)).toBeNull()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('the selection is captured at click: changing it while the dialog is open changes neither count nor call', async () => {
    open(['a', 'b'])
    expect(await dialog()).toHaveTextContent(c.title(2))
    pick('c') // fireEvent reaches the aria-hidden page behind the modal
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await screen.findByText(c.done(2))
    expect(c.action).toHaveBeenCalledWith(['a', 'b'], DATE)
  })

  it("shows the SERVER's count, not the selection size", async () => {
    c.action.mockResolvedValueOnce({ ok: true, count: 1 })
    open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    expect(await screen.findByText(c.done(1))).toBeInTheDocument()
    expect(screen.queryByText(c.done(2))).toBeNull()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    c.action.mockReturnValue(slow.promise)
    open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    const pending = await dialogBtn(c.pendingLabel)
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(c.action).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true, count: 2 })
    expect(await screen.findByText(c.done(2))).toBeInTheDocument()
  })

  it('a returned { error } shows it in the page toast, keeps the selection, closes, and a retry works', async () => {
    c.action.mockResolvedValueOnce({ error: 'Too many selected (max 100)' })
    open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    expect(await screen.findByText('Error: Too many selected (max 100)')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(selectedBadge(2)).toBeInTheDocument()
    await clickWhenEnabled(() => barBtn(c.trigger))
    await clickWhenEnabled(confirmBtn(c.confirmLabel))
    expect(await screen.findByText(c.done(2))).toBeInTheDocument()
    expect(c.action).toHaveBeenCalledTimes(2)
  })

  it('a rejected call shows a fixed sentence (never the raw text) in the page toast, leaves a breadcrumb, repaints once, closes, and a retry works', async () => {
    c.action.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    expect(await screen.findByText(c.rejected)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', c.crumb)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(selectedBadge(2)).toBeInTheDocument()
    await clickWhenEnabled(() => barBtn(c.trigger))
    await clickWhenEnabled(confirmBtn(c.confirmLabel))
    expect(await screen.findByText(c.done(2))).toBeInTheDocument()
  })

  it('a rejected call with the server unreachable: no refresh (no hard reload), connection toast, fixed sentence stays, selection kept', async () => {
    ping.setReachable(false)
    c.action.mockRejectedValueOnce(new Error('Failed to fetch'))
    open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    expect(await screen.findByText(c.rejected)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(selectedBadge(2)).toBeInTheDocument()
  })

  it('a returned { error } after an owed (unreachable) rejection runs the owed refresh', async () => {
    ping.setReachable(false)
    c.action.mockRejectedValueOnce(new Error('drop'))
    open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await screen.findByText(c.rejected)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    c.action.mockResolvedValueOnce({ error: 'Too many selected (max 100)' })
    await clickWhenEnabled(() => barBtn(c.trigger))
    await clickWhenEnabled(confirmBtn(c.confirmLabel))
    expect(await screen.findByText('Error: Too many selected (max 100)')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection shows no error and closes the dialog', async () => {
    c.action.mockRejectedValueOnce(nextRedirect())
    open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText(/^Error/)).toBeNull()
    expect(screen.queryByText(/^✓/)).toBeNull()
  })

  it('is not offered without the manhour edit right', () => {
    render(ui([row('a', true)], { canEdit: false }))
    pick('a')
    expect(screen.queryByRole('button', { name: c.trigger })).toBeNull()
  })
})

describe('DarDashboardClient enrol / un-enrol confirmation', () => {
  const open = (rows = [row('a', false), row('b', true), row('c', false)], ids = ['a', 'b']) => {
    const view = render(ui(rows))
    pick(...ids)
    fireEvent.click(barBtn('Bulk enroll'))
    return view
  }

  it('Enroll when not every selected row is enrolled: in-app dialog, never window.confirm, nothing called yet', async () => {
    open()
    expect(await dialog()).toHaveTextContent('Enroll 2 detachment(s)?')
    expect(await dialog()).toHaveTextContent('Supervisors will be able to file DAR. Compliance metrics will start counting these detachments from today.')
    // The payroll consequence is stated plainly: DAR-only hours from today, Stop from tomorrow.
    expect(await dialog()).toHaveTextContent(/only the DAR fills payroll hours at these sites/)
    expect(await dialog()).toHaveTextContent(/sound-offs become evidence and suggestions/)
    expect(await dialog()).toHaveTextContent(/Stopping takes effect from tomorrow/)
    expect(await dialogBtn('Enroll')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(toggleBulk).not.toHaveBeenCalled()
  })

  it('Un-enroll when every selected row is enrolled, and sends nextValue=false', async () => {
    open([row('a', true), row('b', true)], ['a', 'b'])
    expect(await dialog()).toHaveTextContent('Un-enroll 2 detachment(s)?')
    expect(await dialog()).toHaveTextContent('DAR submissions for these detachments will stop counting toward compliance metrics.')
    fireEvent.click(await dialogBtn('Un-enroll'))
    expect(await screen.findByText('✓ Un-enrolled 2 detachment(s)')).toBeInTheDocument()
    expect(toggleBulk).toHaveBeenCalledTimes(1)
    expect(toggleBulk).toHaveBeenCalledWith(['a', 'b'], false)
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    open()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toggleBulk).not.toHaveBeenCalled()
    expect(selectedBadge(2)).toBeInTheDocument()
  })

  it('Confirm enrols exactly the ids counted in the title, then toasts and clears the selection', async () => {
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('✓ Enrolled 2 detachment(s)')).toBeInTheDocument()
    expect(toggleBulk).toHaveBeenCalledTimes(1)
    expect(toggleBulk).toHaveBeenCalledWith(['a', 'b'], true)
    expect(selectedBadge(2)).toBeNull()
  })

  it('sends only the VISIBLE selected ids: a selected row that was filtered out is not toggled', async () => {
    const view = render(ui([row('a', false), row('b', false), row('c', false)]))
    pick('a', 'b', 'c')
    // a filter hides c while it is still in the selection
    view.rerender(ui([row('a', false), row('b', false)]))
    fireEvent.click(barBtn('Bulk enroll'))
    expect(await dialog()).toHaveTextContent('Enroll 2 detachment(s)?')
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('✓ Enrolled 2 detachment(s)')).toBeInTheDocument()
    expect(toggleBulk).toHaveBeenCalledWith(['a', 'b'], true)
  })

  it('verb, direction and ids are fixed at click even if the rows change while the dialog is open', async () => {
    const view = open([row('a', true), row('b', true)], ['a', 'b'])
    expect(await dialog()).toHaveTextContent('Un-enroll 2 detachment(s)?')
    view.rerender(ui([row('a', false), row('b', false)]))
    expect(await dialog()).toHaveTextContent('Un-enroll 2 detachment(s)?')
    fireEvent.click(await dialogBtn('Un-enroll'))
    await screen.findByText('✓ Un-enrolled 2 detachment(s)')
    expect(toggleBulk).toHaveBeenCalledWith(['a', 'b'], false)
  })

  it('a partial result shows the warning with both counts and KEEPS the selection', async () => {
    toggleBulk.mockResolvedValueOnce({ ok: true, count: 1, already: 0, noPosts: 0 })
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('⚠ Only 1 of 2 enrolled — some rows were skipped (RLS or stale state).')).toBeInTheDocument()
    expect(screen.queryByText(/^✓/)).toBeNull()
    expect(selectedBadge(2)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('already-enrolled rows are reported as such, not as skipped: success toast, selection cleared', async () => {
    toggleBulk.mockResolvedValueOnce({ ok: true, count: 1, already: 1, noPosts: 0 })
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('✓ Enrolled 1 detachment(s) (1 already enrolled)')).toBeInTheDocument()
    expect(screen.queryByText(/^⚠/)).toBeNull()
    expect(selectedBadge(2)).toBeNull()
  })

  it('still warns when rows are missing even after counting the already-enrolled ones', async () => {
    toggleBulk.mockResolvedValueOnce({ ok: true, count: 0, already: 1, noPosts: 0 })
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('⚠ Only 0 of 2 enrolled (1 already enrolled) — some rows were skipped (RLS or stale state).')).toBeInTheDocument()
    expect(selectedBadge(2)).toBeInTheDocument()
  })

  // Catches: sites skipped for having no posts read as a clean success, or blamed on RLS.
  it('sites skipped for having no active posts are named as such, and the selection is kept', async () => {
    toggleBulk.mockResolvedValueOnce({ ok: true, count: 1, already: 0, noPosts: 1 })
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('⚠ Enrolled 1 detachment(s). 1 skipped: no active posts. Add their posts first, then turn DAR on.')).toBeInTheDocument()
    expect(selectedBadge(2)).toBeInTheDocument()
  })

  it('the partial warning for Un-enroll reads "un-enrolled"', async () => {
    toggleBulk.mockResolvedValueOnce({ ok: true, count: 1, already: 0, noPosts: 0 })
    open([row('a', true), row('b', true)], ['a', 'b'])
    fireEvent.click(await dialogBtn('Un-enroll'))
    expect(await screen.findByText('⚠ Only 1 of 2 un-enrolled — some rows were skipped (RLS or stale state).')).toBeInTheDocument()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    toggleBulk.mockReturnValue(slow.promise)
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    const pending = await dialogBtn('Enrolling…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(toggleBulk).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true, count: 2 })
    expect(await screen.findByText('✓ Enrolled 2 detachment(s)')).toBeInTheDocument()
  })

  it('Un-enroll shows "Un-enrolling…" while pending', async () => {
    // released at the end: React entangles async transitions across roots, so a never-settled one would stall the next test's isPending
    const slow = deferred<unknown>()
    toggleBulk.mockReturnValue(slow.promise)
    open([row('a', true), row('b', true)], ['a', 'b'])
    fireEvent.click(await dialogBtn('Un-enroll'))
    expect(await dialogBtn('Un-enrolling…')).toBeDisabled()
    slow.resolve({ ok: true, count: 2 })
    expect(await screen.findByText('✓ Un-enrolled 2 detachment(s)')).toBeInTheDocument()
  })

  it('a returned { error } shows it in the page toast, keeps the selection, closes, and a retry works', async () => {
    toggleBulk.mockResolvedValueOnce({ error: 'Too many selected (max 100)' })
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('Error: Too many selected (max 100)')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(selectedBadge(2)).toBeInTheDocument()
    await clickWhenEnabled(() => barBtn('Bulk enroll'))
    await clickWhenEnabled(confirmBtn('Enroll'))
    expect(await screen.findByText('✓ Enrolled 2 detachment(s)')).toBeInTheDocument()
    expect(toggleBulk).toHaveBeenCalledTimes(2)
  })

  it('a rejected call shows a fixed sentence (never the raw text) in the page toast, leaves a breadcrumb, repaints once, closes, and a retry works', async () => {
    toggleBulk.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('Error: Enroll failed — check your connection and try again. It may already be enrolled.')).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar-dashboard:bulk-enrol')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => barBtn('Bulk enroll'))
    await clickWhenEnabled(confirmBtn('Enroll'))
    expect(await screen.findByText('✓ Enrolled 2 detachment(s)')).toBeInTheDocument()
  })

  it('a rejected call with the server unreachable: no refresh (no hard reload), connection toast, fixed sentence stays', async () => {
    ping.setReachable(false)
    toggleBulk.mockRejectedValueOnce(new Error('Failed to fetch'))
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    expect(await screen.findByText('Error: Enroll failed — check your connection and try again. It may already be enrolled.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT rejection shows no error and closes the dialog', async () => {
    toggleBulk.mockRejectedValueOnce(nextRedirect())
    open()
    fireEvent.click(await dialogBtn('Enroll'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText(/^Error/)).toBeNull()
    expect(screen.queryByText(/^[✓⚠]/)).toBeNull()
  })

  it('is not offered without the clients edit right', () => {
    render(ui([row('a', false)], { canEditClients: false }))
    pick('a')
    expect(screen.queryByRole('button', { name: 'Bulk enroll' })).toBeNull()
  })

  it('does not open already "Enrolling…" because a reminder just ran', async () => {
    render(ui([row('a', false), row('b', false)]))
    pick('a', 'b')
    fireEvent.click(barBtn('Send DC reminder'))
    fireEvent.click(await dialogBtn('Send'))
    await screen.findByText('✓ Sent 2 reminder(s)')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    pick('a', 'b')
    await clickWhenEnabled(() => barBtn('Bulk enroll'))
    expect(await dialogBtn('Enroll')).toBeEnabled()
  })
})

describe('DarDashboardClient page toast timer', () => {
  it("an earlier toast's timeout does not wipe a newer toast", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    render(ui([row('a', true), row('b', true)]))
    // toast A (4 s timer)
    pick('a', 'b')
    fireEvent.click(barBtn('Send DC reminder'))
    fireEvent.click(await dialogBtn('Send'))
    expect(await screen.findByText('✓ Sent 2 reminder(s)')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(screen.getByText('✓ Sent 2 reminder(s)')).toBeInTheDocument()
    // toast B replaces A at ~3 s (its own 4 s timer runs to ~7 s)
    pick('a', 'b')
    fireEvent.click(barBtn('Request IDOF review'))
    fireEvent.click(await dialogBtn('Request'))
    expect(await screen.findByText('✓ Requested 2 IDOF review(s)')).toBeInTheDocument()
    // ~4.5 s: A's timer has fired, B must survive it
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(screen.getByText('✓ Requested 2 IDOF review(s)')).toBeInTheDocument()
    // ~7.2 s: B's own timer has fired
    await act(async () => { await vi.advanceTimersByTimeAsync(2700) })
    expect(screen.queryByText('✓ Requested 2 IDOF review(s)')).toBeNull()
  })
})
