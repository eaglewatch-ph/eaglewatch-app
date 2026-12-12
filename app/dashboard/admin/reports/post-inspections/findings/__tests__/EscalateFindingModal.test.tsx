import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import EscalateFindingModal from '../EscalateFindingModal'

// escalateFindingToIas no longer revalidatePath — this modal's router.refresh()
// is the only repaint of the findings list (it now shows the linked case).
const { refresh, escalate, prefill, toast } = vi.hoisted(() => ({
  refresh: vi.fn(), escalate: vi.fn(), prefill: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast }))
vi.mock('../actions', () => ({ escalateFindingToIas: escalate, getFindingEscalationPrefill: prefill }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => <div data-testid="picker" /> }))

const PREFILL = {
  ok: true,
  data: {
    findingTitle: 'Missed round', severity: 'serious', kind: 'missed_round', narrative: null,
    subject: { employeeId: 'emp-1', fullName: 'Juan Dela Cruz', role: 'guard' },
  },
}

async function open() {
  const onClose = vi.fn()
  render(<EscalateFindingModal findingId="f1" onClose={onClose} />)
  const file = await screen.findByRole('button', { name: 'File case' })
  await waitFor(() => expect(file).toBeEnabled())
  return { onClose, file }
}

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('EscalateFindingModal', () => {
  beforeEach(() => { vi.clearAllMocks(); prefill.mockResolvedValue(PREFILL) })

  it('ok: refreshes exactly once, then closes', async () => {
    escalate.mockResolvedValueOnce({ ok: true, data: { iasId: 'i1', blotterCaseNo: 'B-1', alreadyExisted: false } })
    const { onClose, file } = await open()
    fireEvent.click(file)
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(escalate).toHaveBeenCalledWith({ findingId: 'f1', subjectEmployeeId: 'emp-1' })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('returned error (nothing filed): shows it, no refresh, stays open and re-enabled', async () => {
    escalate.mockResolvedValueOnce({ error: 'Already closed' })
    const { onClose, file } = await open()
    fireEvent.click(file)
    await screen.findByText('Already closed')
    expect(refresh).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'File case' })).toBeEnabled())
  })

  it('rejected action: fixed message (not the raw error), re-enables the dialog, refreshes ONCE (the case may be filed)', async () => {
    escalate.mockRejectedValueOnce(new Error('network'))
    const { onClose, file } = await open()
    await act(async () => { fireEvent.click(file) })
    await screen.findByText('Escalate failed — check your connection and try again.')
    expect(screen.queryByText('network')).toBeNull()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'File case' })).toBeEnabled())
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    escalate.mockRejectedValueOnce(new Error('network'))
    const { onClose, file } = await open()
    await act(async () => { fireEvent.click(file) })
    await screen.findByText('Escalate failed — check your connection and try again.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Escalate failed — check your connection and try again.')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('prefill REJECTS: short connection message (not the raw error), Loading… cleared, File case stays disabled', async () => {
    prefill.mockReset().mockRejectedValueOnce(new Error('Failed to find Server Action "abc123"'))
    render(<EscalateFindingModal findingId="f1" onClose={vi.fn()} />)
    expect(await screen.findByText("Couldn't load the finding — check your connection and try again.")).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(screen.getByRole('button', { name: 'File case' })).toBeDisabled()
  })
})

// A throw AFTER a successful escalate (toast / onClose) is not a failed escalate: it must
// not reach the rejection catch (which would say "Escalate failed" and refresh a second time).
describe('EscalateFindingModal — a throw after a successful escalate', () => {
  const realListeners = process.listeners('unhandledRejection')
  beforeEach(() => {
    vi.clearAllMocks(); prefill.mockResolvedValue(PREFILL)
    // the post-success throw surfaces as an unhandled rejection of the click handler — swallow it here
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', () => {})
  })
  afterEach(() => {
    process.removeAllListeners('unhandledRejection')
    for (const l of realListeners) process.on('unhandledRejection', l as never)
  })

  it('onClose throws after the refresh: still exactly ONE refresh, no "Escalate failed"', async () => {
    escalate.mockResolvedValueOnce({ ok: true, data: { iasId: 'i1', blotterCaseNo: 'B-1', alreadyExisted: false } })
    const onClose = vi.fn(() => { throw new Error('parent blew up') })
    render(<EscalateFindingModal findingId="f1" onClose={onClose} />)
    const file = await screen.findByRole('button', { name: 'File case' })
    await waitFor(() => expect(file).toBeEnabled())
    await act(async () => { fireEvent.click(file) })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/Escalate failed/)).toBeNull()
  })

  it('toast throws: the repaint still happens once (it runs before the toast)', async () => {
    escalate.mockResolvedValueOnce({ ok: true, data: { iasId: 'i1', blotterCaseNo: 'B-1', alreadyExisted: false } })
    toast.success.mockImplementationOnce(() => { throw new Error('toast blew up') })
    render(<EscalateFindingModal findingId="f1" onClose={vi.fn()} />)
    const file = await screen.findByRole('button', { name: 'File case' })
    await waitFor(() => expect(file).toBeEnabled())
    await act(async () => { fireEvent.click(file) })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/Escalate failed/)).toBeNull()
  })
})
