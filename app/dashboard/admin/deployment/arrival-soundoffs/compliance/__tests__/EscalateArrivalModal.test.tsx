import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const escalateArrivalChronic = vi.fn()
vi.mock('../../escalate-actions', () => ({
  escalateArrivalChronic: (...a: unknown[]) => escalateArrivalChronic(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import EscalateArrivalModal, { type EscalateTarget } from '../EscalateArrivalModal'

const FILED_REJECTED = 'Filing the case failed — check your connection and try again. It may already be filed.'

const target: EscalateTarget = {
  guardId: 'g1', guardName: 'Leo Leave', detachmentId: 'd1', detachmentName: 'Det One', windowDays: 30,
  missed: [{ movementId: 'm1', effectiveDate: '2026-10-01', dateLabel: 'Oct 1', shift: 'DS', deadline: '2026-10-01T08:00:00Z' }],
  late: [],
}

const onClose = vi.fn()
const onFiled = vi.fn()
const renderModal = () => render(<EscalateArrivalModal target={target} onClose={onClose} onFiled={onFiled} />)
const submitBtn = () => screen.getByRole('button', { name: 'File discipline case' })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  escalateArrivalChronic.mockResolvedValue({ ok: true, iasId: 'i1', blotter: 'B-1' })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('EscalateArrivalModal submit', () => {
  it('a rejected call shows the fixed sentence (never the caught text), records it, re-reads once and stays open', async () => {
    escalateArrivalChronic.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderModal()
    fireEvent.click(submitBtn())
    expect(await screen.findByText(FILED_REJECTED)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'arrival-compliance:escalate')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onFiled).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    // the form is usable again: a retry resolves through the server's own dedup (alreadyFiled -> ok) and hands off
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    fireEvent.click(submitBtn())
    await waitFor(() => expect(onFiled).toHaveBeenCalledTimes(1))
    expect(escalateArrivalChronic).toHaveBeenCalledTimes(2)
  })

  it('a rejected call with the server unreachable: no refresh, the unsaved-edits toast is shown, the fixed failure text stays', async () => {
    ping.setReachable(false)
    escalateArrivalChronic.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderModal()
    fireEvent.click(submitBtn())
    expect(await screen.findByText(FILED_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(FILED_REJECTED)).toBeInTheDocument()
    expect(onFiled).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a returned { ok: false } after an unreachable rejection pays the owed re-read once the server answers', async () => {
    ping.setReachable(false)
    escalateArrivalChronic.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderModal()
    fireEvent.click(submitBtn())
    expect(await screen.findByText(FILED_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    escalateArrivalChronic.mockResolvedValueOnce({ ok: false, error: 'Some of these dates were already filed — refresh and try again.' })
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    fireEvent.click(submitBtn())
    expect(await screen.findByText('Some of these dates were already filed — refresh and try again.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    escalateArrivalChronic.mockRejectedValueOnce('boom')
    renderModal()
    fireEvent.click(submitBtn())
    expect(await screen.findByText(FILED_REJECTED)).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT rejection shows nothing and re-reads nothing', async () => {
    escalateArrivalChronic.mockRejectedValueOnce(nextRedirect())
    renderModal()
    fireEvent.click(submitBtn())
    await waitFor(() => expect(escalateArrivalChronic).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(FILED_REJECTED)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a returned { ok: false } keeps showing the server text, with no re-read', async () => {
    escalateArrivalChronic.mockResolvedValueOnce({ ok: false, error: 'Some of these dates were already filed — refresh and try again.' })
    renderModal()
    fireEvent.click(submitBtn())
    expect(await screen.findByText('Some of these dates were already filed — refresh and try again.')).toBeInTheDocument()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('EscalateArrivalModal focus return', () => {
  beforeEach(() => { cleanup() })

  // Radix hands focus back only to a registered DialogTrigger; this dialog has none, so closing left focus on <body>
  // and a keyboard user lost their place in the list.
  function Harness() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>Open it</button>
        {open && <EscalateArrivalModal target={target} onClose={() => setOpen(false)} onFiled={() => {}} />}
      </>
    )
  }

  it('Escape puts focus back on the button that opened it', async () => {
    render(<Harness />)
    const opener = screen.getByRole('button', { name: 'Open it' })
    opener.focus()
    fireEvent.click(opener)
    await screen.findByRole('dialog')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })
})
