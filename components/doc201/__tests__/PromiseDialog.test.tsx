import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// PromiseDialog: lanes come from the server, the pending renewal is the DEFAULT and the current document stays switchable (R9-3); the
// date defaults to the SERVER day + 7 (never the clock); success does not refresh (the action revalidated), a stale answer refreshes once.
const m = vi.hoisted(() => ({
  refresh: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }, crumb: vi.fn(),
  hrData: vi.fn(), collectData: vi.fn(), record: vi.fn(), collect: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: m.toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.crumb }))
vi.mock('@/lib/doc201/promise-actions', () => ({
  getPromiseDialogData: m.hrData, getCollectDialogData: m.collectData, recordHardCopyPromise: m.record, markOriginalCollected: m.collect,
}))

import PromiseDialog from '../PromiseDialog'
import { SafeRefreshSettler } from '@/components/offline/SafeRefreshSettler'

const TARGET = { employeeId: 'g1', docKey: 'nbi_clearance', docLabel: 'NBI', guardName: 'Juan Cruz' }
const DATA = {
  today: '2026-11-09', guardName: 'Juan Cruz',
  lanes: [
    { lane: 'pending', label: 'For the renewal submitted Nov 6, 2026 — pending', target: { kind: 'pending', submissionId: 'sub-1' } },
    { lane: 'current', label: 'For the current document — expires Mar 1, 2026', target: { kind: 'current', expectedGeneration: 'gen-1' } },
  ],
  promisers: [{ role: 'guard', userId: null, label: 'Juan Cruz (guard)' }, { role: 'supervisor', userId: 'sup-1', label: 'Sup A (supervisor)' }],
}

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  vi.resetAllMocks()
  ping = stubPing()
  m.hrData.mockResolvedValue({ ok: true, data: DATA })
  m.collectData.mockResolvedValue({ ok: true, data: { ...DATA, promisers: [] } })
  m.record.mockResolvedValue({ ok: true, data: { ledgerId: 1, promiseId: 'p' } })
  m.collect.mockResolvedValue({ ok: true, data: { ledgerId: 2, promiseId: 'p' } })
})

describe('PromiseDialog', () => {
  it('HR: defaults to the pending lane and the server day + 7; submits that lane and the picked promiser', async () => {
    const onClose = vi.fn()
    render(<PromiseDialog target={TARGET} mode="hr_promise" onClose={onClose} />)
    const pending = await screen.findByLabelText('For the renewal submitted Nov 6, 2026 — pending')
    expect(pending).toBeChecked()
    expect((screen.getByLabelText('Will hand in the original by') as HTMLInputElement).value).toBe('2026-11-16')
    fireEvent.change(screen.getByLabelText('Due date set by'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }))
    await waitFor(() => expect(m.record).toHaveBeenCalledTimes(1))
    expect(m.record.mock.calls[0][0]).toMatchObject({
      employeeId: 'g1', docKey: 'nbi_clearance', promisedBy: '2026-11-16', lane: { kind: 'pending', submissionId: 'sub-1' },
      promiser: { role: 'supervisor', userId: 'sup-1' },
    })
    expect(m.record.mock.calls[0][0].promiseId).toMatch(/^[0-9a-f-]{36}$/)
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(m.refresh).not.toHaveBeenCalled()
  })

  it('switching to the current document sends the generation lane', async () => {
    render(<PromiseDialog target={TARGET} mode="hr_promise" onClose={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('For the current document — expires Mar 1, 2026'))
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }))
    await waitFor(() => expect(m.record).toHaveBeenCalled())
    expect(m.record.mock.calls[0][0].lane).toEqual({ kind: 'current', expectedGeneration: 'gen-1' })
  })

  it('supervisor: no promiser picker, "Mark collected" calls the collected action', async () => {
    render(<PromiseDialog target={TARGET} mode="collected" onClose={vi.fn()} />)
    await screen.findByLabelText('For the renewal submitted Nov 6, 2026 — pending')
    expect(screen.queryByLabelText('Due date set by')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Mark collected' }))
    await waitFor(() => expect(m.collect).toHaveBeenCalledTimes(1))
    expect(m.collect.mock.calls[0][0]).toMatchObject({ handOverBy: '2026-11-16', lane: { kind: 'pending', submissionId: 'sub-1' } })
    expect(m.record).not.toHaveBeenCalled()
  })

  it('a stale answer shows the sentence, keeps the dialog open and repaints once', async () => {
    m.record.mockResolvedValue({ error: 'That renewal is no longer pending — refreshed', stale: true })
    const onClose = vi.fn()
    render(<PromiseDialog target={TARGET} mode="hr_promise" onClose={onClose} />)
    await screen.findByLabelText('Due date set by')
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }))
    await screen.findByText('That renewal is no longer pending — refreshed')
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a stale answer with the server unreachable: no refresh (a bare one would reload the page under the open form), the connection toast shows', async () => {
    ping.setReachable(false)
    m.record.mockResolvedValue({ error: 'That renewal is no longer pending — refreshed', stale: true })
    render(<PromiseDialog target={TARGET} mode="hr_promise" onClose={vi.fn()} />)
    await screen.findByLabelText('Due date set by')
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }))
    await screen.findByText('That renewal is no longer pending — refreshed')
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })

  it('a rejected call: fixed retry text + action.rejected breadcrumb + one refresh (owed to the close, never under the open form)', async () => {
    m.record.mockRejectedValue(new Error('boom detail'))
    const { rerender } = render(<PromiseDialog target={TARGET} mode="hr_promise" onClose={vi.fn()} />)
    await screen.findByLabelText('Due date set by')
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }))
    await screen.findByText(/Record failed — check your connection and try again\. It may already be recorded\./)
    expect(screen.queryByText(/boom detail/)).toBeNull()
    expect(m.crumb).toHaveBeenCalledWith('action.rejected', 'doc201:record-promise')
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()   // the dialog is still open
    rerender(<PromiseDialog target={null} mode="hr_promise" onClose={vi.fn()} />)
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected call, then the host unmounts the open dialog: the owed refresh is handed to the settler and runs', async () => {
    m.record.mockRejectedValue(new Error('boom detail'))
    render(<SafeRefreshSettler />)
    const { unmount } = render(<PromiseDialog target={TARGET} mode="hr_promise" onClose={vi.fn()} />)
    await screen.findByLabelText('Due date set by')
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }))
    await screen.findByText(/Record failed — check your connection and try again\. It may already be recorded\./)
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()   // the dialog is still open
    unmount()
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected call with the server unreachable: no refresh on close, the connection toast shows, the failure text stays until closed', async () => {
    ping.setReachable(false)
    m.record.mockRejectedValue(new Error('boom detail'))
    const { rerender } = render(<PromiseDialog target={TARGET} mode="hr_promise" onClose={vi.fn()} />)
    await screen.findByLabelText('Due date set by')
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }))
    await screen.findByText(/Record failed — check your connection and try again\./)
    rerender(<PromiseDialog target={null} mode="hr_promise" onClose={vi.fn()} />)
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })

  it('a load refusal (not a supervisor) is shown and nothing can be submitted', async () => {
    m.collectData.mockResolvedValue({ error: "You don't have permission to do that." })
    render(<PromiseDialog target={TARGET} mode="collected" onClose={vi.fn()} />)
    await screen.findByText("You don't have permission to do that.")
    expect(screen.queryByRole('button', { name: 'Mark collected' })).toBeNull()
  })
})

describe('PromiseDialog: HR "collected" on a supervisor\'s behalf', () => {
  it('asks the server for the HR variant, shows the Collected by picker and sends the picked supervisor', async () => {
    m.collectData.mockResolvedValue({ ok: true, data: { ...DATA, promisers: [{ role: 'supervisor', userId: 'sup-1', label: 'Sup A (supervisor)' }, { role: 'supervisor', userId: 'sup-2', label: 'Sup B (covering)' }] } })
    render(<PromiseDialog target={TARGET} mode="collected" onBehalf onClose={vi.fn()} />)
    const picker = await screen.findByLabelText('Collected by')
    expect(m.collectData).toHaveBeenCalledWith('g1', 'nbi_clearance', true)
    fireEvent.change(picker, { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Mark collected' }))
    await waitFor(() => expect(m.collect).toHaveBeenCalled())
    expect(m.collect.mock.calls[0][0]).toMatchObject({ employeeId: 'g1', docKey: 'nbi_clearance', onBehalfOfUserId: 'sup-2', lane: { kind: 'pending', submissionId: 'sub-1' } })
  })
  it("a supervisor's own dialog has no picker and sends no onBehalfOfUserId", async () => {
    render(<PromiseDialog target={TARGET} mode="collected" onClose={vi.fn()} />)
    await screen.findByLabelText("I'll hand the original to HR by")
    expect(screen.queryByLabelText('Collected by')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Mark collected' }))
    await waitFor(() => expect(m.collect).toHaveBeenCalled())
    expect(m.collect.mock.calls[0][0].onBehalfOfUserId).toBeUndefined()
    expect(m.collectData).toHaveBeenCalledWith('g1', 'nbi_clearance')
  })
})
