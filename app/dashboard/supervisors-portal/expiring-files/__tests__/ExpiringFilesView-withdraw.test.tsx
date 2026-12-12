import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'

// withdrawDoc201Renewal no longer revalidatePath(): ExpiringFilesView.runConfirmedAction is the one repaint.
//  success -> x1 (replace additionally opens the submit dialog); returned { error } -> x0 except the stale-list
//  conflicts (gone / not pending / already decided -> x1); a REJECTED call may follow a committed withdraw
//  -> PR B message + breadcrumb + one PROBED refresh (useSafeRefresh: nothing is refreshed while the server is unreachable), the replace dialog is NOT opened, and the row's busy state is restored.
const { refresh, breadcrumb, withdraw, toastError, toastSuccess, toastDismiss } = vi.hoisted(() => ({
  refresh: vi.fn(), breadcrumb: vi.fn(), withdraw: vi.fn(), toastError: vi.fn(), toastSuccess: vi.fn(), toastDismiss: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ readParams: () => new URLSearchParams(), writeParams: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('sonner', () => ({ toast: { error: toastError, success: toastSuccess, dismiss: toastDismiss } }))
vi.mock('../actions', () => ({ withdrawDoc201Renewal: withdraw }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({
  default: ({ target }: { target: { guardName: string } | null }) => (target ? <div data-testid="renewal-dialog">{target.guardName}</div> : null),
}))

import ExpiringFilesView from '../ExpiringFilesView'
const STALE_MESSAGES = ['Submission not found.', 'Only pending submissions can be withdrawn.', 'This submission was already decided.']

const PENDING = [{
  guard: { id: 'g-1', fullName: 'Juan Dela Cruz', guardCode: 'G-001', position: null, detachmentId: 'd-1', detachmentName: 'Alpha' },
  submission: {
    id: 'sub-1', employeeId: 'g-1', docKey: 'nbi_clearance', status: 'pending', oldExpiry: '2026-01-01', proposedExpiry: '2027-01-01',
    documentNumber: null, fileName: 'scan.pdf', submittedAt: '2026-10-01T00:00:00Z', rejectedReason: null, selfSubmitted: false,
  },
}]
const FRESHNESS = { newestImport: null, newestFileDate: null, types: [], lagging: [] }
const MSG = (verb: string) => `${verb} failed — check your connection and try again. The submission may already be withdrawn.`

function mount(pendingRows: unknown[] = PENDING) {
  return render(
    <ExpiringFilesView
      expiredRows={[]} expiringRows={[]} renewedRows={[]} pendingRows={pendingRows as never} pendingKeys={[]}
      canSubmit freshness={FRESHNESS as never} today="2026-10-06" isAdmin initialTab="pending"
      highlightGuardId={null} showDetachment={false} rosterHref="/x" chaseListDetachmentId={null}
    />,
  )
}
async function confirm(kind: 'withdraw' | 'replace') {
  mount()
  fireEvent.click(screen.getAllByRole('button', { name: kind === 'withdraw' ? 'Withdraw' : 'Replace scan' })[0])
  const dlg = await screen.findByRole('alertdialog')
  fireEvent.click(within(dlg).getByRole('button', { name: kind === 'withdraw' ? 'Withdraw' : 'Withdraw & replace' }))
  await waitFor(() => expect(withdraw).toHaveBeenCalledTimes(1))
  expect(withdraw).toHaveBeenCalledWith('sub-1', undefined)
}
// The row's own button reads "Working…" while busy; wait for it to come back.
const settled = () => waitFor(() => {
  expect(screen.queryAllByRole('button', { name: 'Working…' })).toHaveLength(0)
  expect(screen.getAllByRole('button', { name: 'Withdraw' })[0]).toBeEnabled()
})

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.resetAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ExpiringFilesView.runConfirmedAction — one render per click', () => {
  it('withdraw success: toast, refresh x1, dialog not opened', async () => {
    withdraw.mockResolvedValue({ ok: true })
    await confirm('withdraw')
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Submission withdrawn.'))
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('renewal-dialog')).toBeNull()
  })

  it('replace success: submit dialog opens for that guard, refresh x1', async () => {
    withdraw.mockResolvedValue({ ok: true })
    await confirm('replace')
    expect((await screen.findByTestId('renewal-dialog')).textContent).toBe('Juan Dela Cruz')
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } that wrote nothing and left the list right (authz): toast, refresh x0, busy restored', async () => {
    withdraw.mockResolvedValue({ error: 'Not authorised.' })
    await confirm('withdraw')
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Not authorised.'))
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each(STALE_MESSAGES)(
    'stale-list conflict %j ({ stale: true }): toast, refresh x1 so the row disappears, busy restored', async (error) => {
      withdraw.mockResolvedValue({ error, stale: true })
      await confirm('withdraw')
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(error))
      await settled()
      expect(refresh).toHaveBeenCalledTimes(1)
    })

  it('the flag, not the message text, decides the repaint: same message without stale: refresh x0', async () => {
    withdraw.mockResolvedValue({ error: 'This submission was already decided.' })
    await confirm('withdraw')
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('This submission was already decided.'))
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('stale conflict on replace: refresh x1 and the replace dialog is NOT opened', async () => {
    withdraw.mockResolvedValue({ error: 'This submission was already decided.', stale: true })
    await confirm('replace')
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('This submission was already decided.'))
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('renewal-dialog')).toBeNull()
  })

  it('withdraw rejects: PR B message (no raw text), breadcrumb, refresh x1, busy restored', async () => {
    withdraw.mockRejectedValue(new Error('socket hang up'))
    await confirm('withdraw')
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG('Withdraw')))
    expect(JSON.stringify(toastError.mock.calls)).not.toMatch(/socket hang up/)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201:renewal-withdraw')
    expect(toastSuccess).not.toHaveBeenCalled()
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('replace rejects: "Replace failed" message, breadcrumb, refresh x1, dialog NOT opened, busy restored', async () => {
    withdraw.mockRejectedValue(new Error('boom'))
    await confirm('replace')
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG('Replace')))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201:renewal-withdraw')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('renewal-dialog')).toBeNull()
  })

  it('withdraw rejects with the server unreachable: no refresh (no hard reload), connection toast, failure text, row unlocked', async () => {
    ping.setReachable(false)
    withdraw.mockRejectedValue(new Error('socket hang up'))
    await confirm('withdraw')
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG('Withdraw')))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned non-stale error after an owed (unreachable) rejection runs the owed refresh; the same error with nothing owed does not', async () => {
    ping.setReachable(false)
    withdraw.mockRejectedValueOnce(new Error('drop'))
    await confirm('withdraw')
    await settled()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    expect(refresh).not.toHaveBeenCalled()
    // The server is back: the retry answers with a plain refusal (revalidated nothing) — the refresh the rejection owed must still run.
    ping.setReachable(true)
    withdraw.mockResolvedValueOnce({ error: 'Not authorised.' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Withdraw' })[0])
    const dlg = await screen.findByRole('alertdialog')
    fireEvent.click(within(dlg).getByRole('button', { name: 'Withdraw' }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Not authorised.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('withdraw / replace confirm copy tells the truth about the scan', () => {
  const open = async (name: 'Withdraw' | 'Replace scan', rows?: unknown[]) => {
    mount(rows)
    fireEvent.click(screen.getAllByRole('button', { name })[0])
    return screen.findByRole('alertdialog')
  }
  it('withdraw: withdrawn right away, scan deleted within about 3 days', async () => {
    const dlg = await open('Withdraw')
    expect(dlg).toHaveTextContent('The submission is withdrawn right away and its scan is deleted within about 3 days. The guard returns to the Expired list.')
    expect(dlg).not.toHaveTextContent(/will be removed/)
  })
  it('replace: the current submission is withdrawn immediately and its scan deleted within about 3 days', async () => {
    const dlg = await open('Replace scan')
    expect(dlg).toHaveTextContent('The current submission is withdrawn immediately, and its scan is deleted within about 3 days')
    expect(dlg).toHaveTextContent("you'll need to submit a brand-new renewal")
    expect(dlg).not.toHaveTextContent(/and its scan are withdrawn immediately/)
  })
  it('a guard-submitted withdraw does not claim the scan is deleted on the spot', async () => {
    const self = [{ ...PENDING[0], submission: { ...PENDING[0].submission, selfSubmitted: true } }]
    const dlg = await open('Withdraw', self)
    expect(dlg).toHaveTextContent('This was submitted by the guard themself — they are notified with your reason, so they can fix it and resubmit.')
    expect(dlg).not.toHaveTextContent(/their scan is deleted/)
  })
})
