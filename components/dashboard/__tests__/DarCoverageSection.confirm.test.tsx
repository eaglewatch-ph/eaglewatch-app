import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const revoke = vi.fn()
const grant = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/dar-coverage-actions', () => ({
  grantCoverage: (...a: unknown[]) => grant(...a),
  revokeCoverage: (...a: unknown[]) => revoke(...a),
}))
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ onChange }: { onChange: (e: { id: string } | null) => void }) => <button type="button" onClick={() => onChange({ id: 'e-new' })}>pick</button>,
}))

import { DarCoverageSection } from '../DarCoverageSection'

const MAYBE = 'Revoke failed — check your connection and try again. It may already be revoked.'
const A = {
  id: 'cov-a', covering_employee_id: 'e-a', covering_employee_name: 'Alvarez',
  covering_from: '2026-10-01', covering_until: '2026-10-10', reason: null,
}
const B = {
  id: 'cov-b', covering_employee_id: 'e-b', covering_employee_name: 'Bautista',
  covering_from: '2026-10-05', covering_until: '2026-10-20', reason: 'VL cover',
}

const ui = (rows = [A, B]) => (
  <DarCoverageSection detachmentId="det-1" supervisors={[]} activeCoverage={rows} today="2026-10-06" />
)
// The dialog's own text also names the person, so find the LIST row, not any text match.
const row = (name: string) =>
  screen.getAllByRole('listitem', { hidden: true }).find((li) => li.textContent?.includes(name))!
const rowBtn = (name: string) => () =>
  within(row(name)).getByRole('button', { name: 'Revoke', hidden: true })
const openFor = (name: string, rows = [A, B]) => {
  const view = render(ui(rows))
  fireEvent.click(rowBtn(name)())
  return view
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  revoke.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DarCoverageSection revoke confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openFor('Bautista')
    const d = await dialog()
    expect(d).toHaveTextContent('Revoke this coverage?')
    expect(d).toHaveTextContent("Bautista will stop covering this detachment's DAR.")
    expect(await dialogBtn('Revoke')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(revoke).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and leaves the coverage listed', async () => {
    openFor('Bautista')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revoke).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(row('Bautista')).toBeInTheDocument()
  })

  it('Confirm revokes the clicked row (not another) once, and toasts', async () => {
    openFor('Bautista')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Coverage revoked'))
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith('cov-b', 'det-1')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('keeps the row it was opened for when the list re-renders underneath the dialog', async () => {
    const { rerender } = openFor('Bautista')
    await dialog()
    // a revalidate lands while the dialog is open: Bautista's row is gone, a different one leads
    rerender(ui([A]))
    expect(await dialog()).toHaveTextContent("Bautista will stop covering this detachment's DAR.")
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Coverage revoked'))
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith('cov-b', 'det-1')
  })

  it('stays pending on a slow server: buttons disabled, every Revoke locked, no second call', async () => {
    const slow = deferred<unknown>()
    revoke.mockReturnValue(slow.promise)
    openFor('Alvarez')
    fireEvent.click(await dialogBtn('Revoke'))
    const pending = await dialogBtn('Revoking…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(await dialog()).toHaveTextContent('Revoke this coverage?')
    // the row triggers (behind the modal) are disabled too, so nothing else can be revoked mid-call
    expect(rowBtn('Alvarez')()).toBeDisabled()
    expect(rowBtn('Bautista')()).toBeDisabled()
    await act(async () => { slow.resolve({ ok: true }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(rowBtn('Alvarez')()).toBeEnabled()
  })

  it('a returned { error } shows inline and as a toast, closes, and a retry works', async () => {
    revoke.mockResolvedValueOnce({ error: 'Not allowed' })
    openFor('Alvarez')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed'))
    expect(screen.getByText('Not allowed')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(rowBtn('Alvarez'))
    await clickWhenEnabled(confirmBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Coverage revoked'))
    expect(revoke).toHaveBeenCalledTimes(2)
    expect(revoke).toHaveBeenLastCalledWith('cov-a', 'det-1')
    expect(screen.queryByText('Not allowed')).toBeNull()
  })

  it('a rejected call shows the fixed sentence (never the thrown text), records the breadcrumb, refreshes once, closes, and a retry works', async () => {
    revoke.mockRejectedValueOnce(new Error('Admin access required'))
    openFor('Alvarez')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    expect(screen.getByText(MAYBE)).toBeInTheDocument()
    expect(screen.queryByText('Admin access required')).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar-coverage:revoke')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(rowBtn('Alvarez'))
    await clickWhenEnabled(confirmBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Coverage revoked'))
    expect(revoke).toHaveBeenCalledTimes(2)
  })

  it('a rejected revoke with the server unreachable: fixed sentence stays, connection toast shown, NO refresh', async () => {
    ping.setReachable(false)
    revoke.mockRejectedValueOnce(new Error('Admin access required'))
    openFor('Alvarez')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(2)
    expect(screen.getByText(MAYBE)).toBeInTheDocument()
  })

  it('a rejected grant keeps the form and re-reads before any retry insert (the first may have landed): Grant re-reads, the refreshed list clears the guard, then it inserts', async () => {
    const GRANT_MAYBE = 'Grant failed — check your connection and try again. It may already be granted.'
    grant.mockRejectedValueOnce(new Error('network'))
    const { rerender } = render(ui())
    fireEvent.click(screen.getByRole('button', { name: '+ Grant temporary coverage' }))
    fireEvent.click(screen.getByRole('button', { name: 'pick' }))
    const [from, until] = Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[]
    fireEvent.change(from, { target: { value: '2026-10-07' } })
    fireEvent.change(until, { target: { value: '2026-10-09' } })
    fireEvent.click(screen.getByRole('button', { name: 'Grant' }))
    await waitFor(() => expect(screen.getByText(GRANT_MAYBE)).toBeInTheDocument())
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar-coverage:grant')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the re-read ran (server reachable)
    // retry BEFORE the refreshed props arrive: re-reads again, never inserts
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Grant' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    expect(grant).toHaveBeenCalledTimes(1)
    rerender(ui([A, B, { ...A, id: 'cov-new' }])) // the refreshed list arrived
    grant.mockResolvedValueOnce({ ok: true, id: 'x' })
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Grant' }))
    await waitFor(() => expect(grant).toHaveBeenCalledTimes(2))
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    revoke.mockRejectedValueOnce(new Error(''))
    openFor('Alvarez')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
  })

  it('after a rejection the list shows what the refreshed props say (revoke landed -> row gone; did not -> row stays)', async () => {
    revoke.mockRejectedValueOnce(new Error('Failed to fetch'))
    const { rerender } = openFor('Alvarez')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(ui([B])) // the refresh landed: the revoke had committed
    expect(screen.queryByText(/Alvarez/)).toBeNull()
    rerender(ui([A, B])) // (not committed) the refresh brings the row back unchanged
    expect(row('Alvarez')).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT rejection shows no error and closes the dialog', async () => {
    revoke.mockRejectedValueOnce(nextRedirect())
    openFor('Alvarez')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/failed/)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })
})
