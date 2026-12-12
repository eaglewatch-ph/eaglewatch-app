import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const escalateSinglePostFlag = vi.fn()
const escalateSinglePostBulk = vi.fn()
vi.mock('../escalate-actions', () => ({
  escalateSinglePostFlag: (...a: unknown[]) => escalateSinglePostFlag(...a),
  escalateSinglePostBulk: (...a: unknown[]) => escalateSinglePostBulk(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import { EscalateModal } from '../EscalateModal'

const FILE_REJECTED = 'File failed — check your connection and try again. It may already be filed.'

const group = (n: number) => ({
  detachment_id: `d${n}`, detachment_name: `Det ${n}`, guard_id: `g${n}`, guard_name: `Guard ${n}`,
  flag_code: 'single_post_no_relief', severity: 'high',
  dates: [{ work_date: '2026-09-01', shift: 'DS', detail: 'x' }, { work_date: '2026-09-02', shift: 'DS', detail: 'x' }],
})
const onClose = vi.fn()
const renderModal = (groups = [group(1)]) =>
  render(<EscalateModal groups={groups as never} periodAnchor="2026-09-01" onClose={onClose} />)
const fileBtn = () => screen.getByRole('button', { name: /^(File case|File \d+ cases)$/ })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  escalateSinglePostFlag.mockResolvedValue({ ok: true, iasId: 'i1', blotter: 'B-1' })
  escalateSinglePostBulk.mockResolvedValue({ results: [] })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('single-post-recon EscalateModal submit', () => {
  it('a rejected single filing shows the fixed sentence (never the caught text), records it, re-reads once and stays open', async () => {
    escalateSinglePostFlag.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderModal()
    fireEvent.click(fileBtn())
    expect(await screen.findByText(FILE_REJECTED)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'single-post-recon:escalate')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onClose).not.toHaveBeenCalled()
    // usable again: a retry succeeds (the server dedups by natural key), re-reads and closes
    await waitFor(() => expect(fileBtn()).toBeEnabled())
    fireEvent.click(fileBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('a signed-out rejection shows the signed-out note, keeps the modal open and does not re-read the page', async () => {
    escalateSinglePostFlag.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    renderModal()
    fireEvent.click(fileBtn())
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    expect(screen.queryByText(FILE_REJECTED)).toBeNull()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(fileBtn()).toBeEnabled())
  })

  it('a rejected bulk filing shows the same fixed sentence', async () => {
    escalateSinglePostBulk.mockRejectedValueOnce('boom')
    renderModal([group(1), group(2)])
    fireEvent.click(fileBtn())
    expect(await screen.findByText(FILE_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected filing with the server unreachable: no refresh, connection toast shown, fixed sentence stays, modal stays open', async () => {
    ping.setReachable(false)
    escalateSinglePostFlag.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderModal()
    fireEvent.click(fileBtn())
    expect(await screen.findByText(FILE_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(FILE_REJECTED)).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a returned { ok: false } after a rejected filing (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    escalateSinglePostFlag.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderModal()
    fireEvent.click(fileBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    await waitFor(() => expect(fileBtn()).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    escalateSinglePostFlag.mockResolvedValueOnce({ ok: false, error: 'Already filed for this period.' })
    fireEvent.click(fileBtn())
    expect(await screen.findByText('Already filed for this period.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection shows nothing and re-reads nothing', async () => {
    escalateSinglePostFlag.mockRejectedValueOnce(nextRedirect())
    renderModal()
    fireEvent.click(fileBtn())
    await waitFor(() => expect(escalateSinglePostFlag).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(FILE_REJECTED)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a returned { ok: false } keeps showing the server text, with no re-read', async () => {
    escalateSinglePostFlag.mockResolvedValueOnce({ ok: false, error: 'Already filed for this period.' })
    renderModal()
    fireEvent.click(fileBtn())
    expect(await screen.findByText('Already filed for this period.')).toBeInTheDocument()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
