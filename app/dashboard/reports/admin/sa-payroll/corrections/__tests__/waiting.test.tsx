import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

const m = vi.hoisted(() => ({ cancel: vi.fn(), breadcrumb: vi.fn(), dialogProps: [] as unknown[] }))
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.breadcrumb }))
vi.mock('../../correction-actions', () => ({ cancelWaitingCorrection: m.cancel, previewRevertCorrection: vi.fn(), revertSoundoffCorrection: vi.fn() }))
// the Fix dialog has its own suite; here only the props the Retry button hands it matter
vi.mock('@/components/reports/sa-payroll/SoundoffFixDialog', () => ({
  default: (p: { target: unknown; resume?: unknown; nowMs: number; onClose: () => void }) => {
    m.dialogProps.push(p)
    return <div data-testid="fix-dialog"><button onClick={p.onClose}>close-fix</button></div>
  },
}))

import CorrectionsWaiting, { CANCEL_REJECTED, OWN_LOGIN_UNKNOWN_NOTE } from '../CorrectionsWaiting'
import type { CorrectionListItem } from '@/lib/sa-payroll/corrections/history'

const NOW = Date.parse('2026-05-10T00:00:00Z')
const w = (o: Partial<CorrectionListItem> = {}): CorrectionListItem => ({
  id: 'w1', saId: 'sa1', saName: 'Maria Cruz', soundoffId: 'so1', kind: 'add_end', status: 'requested', reason: 'forgot to sound off',
  requestedAt: '2026-05-09T01:00:00.000Z', proposedAt: null, decisionNote: null, reviewerProposedAt: null, targetSnapshot: null, decidedAt: null, decidedByName: null, revertedAt: null, revertedByName: null, revertReason: null,
  fromAt: null, toAt: '2026-05-05T11:00:00.000Z', createdInTrash: false, ownLoginUnknown: false, targetInTrash: false, isLatestForRows: true, blockedByCorrectionId: null,
  requestedByOwnLogin: false, targetAt: '2026-05-05T00:00:00.000Z', targetType: 'start', ...o,
})
const renderW = (items: CorrectionListItem[], controls: Record<string, boolean> = { w1: true }, extra: Partial<React.ComponentProps<typeof CorrectionsWaiting>> = {}) =>
  render(<CorrectionsWaiting items={items} controls={controls} nowMs={NOW} {...extra} />)

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
beforeEach(() => {
  ping = stubPing()
  toast.error.mockClear()
  for (const f of [m.cancel, m.breadcrumb, router.refresh]) f.mockReset()
  m.dialogProps.length = 0
})

describe('CorrectionsWaiting', () => {
  it('Retry and Cancel show only when controls are on AND the SA did not file it themself', () => {
    const { unmount } = renderW([w()])
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel request' })).toBeInTheDocument()
    unmount()
    const off = renderW([w()], { w1: false })
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel request' })).toBeNull()
    off.unmount()
    renderW([w({ requestedByOwnLogin: true })])
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel request' })).toBeNull()
    expect(screen.getByText('Filed by the SA')).toBeInTheDocument()
  })

  it('an UNKNOWN filer (SA employee row unreadable): no buttons, a note, and NOT the Filed-by-the-SA badge', () => {
    renderW([w({ ownLoginUnknown: true, requestedByOwnLogin: false })])
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel request' })).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(OWN_LOGIN_UNKNOWN_NOTE)
    expect(OWN_LOGIN_UNKNOWN_NOTE).toBe("Couldn't check who filed this — reload to retry.")
    expect(screen.queryByText('Filed by the SA')).toBeNull()
  })

  it('Retry opens the Fix dialog in RESUME mode for this request, with the server nowMs', () => {
    renderW([w()])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByTestId('fix-dialog')).toBeInTheDocument()
    expect(m.dialogProps.at(-1)).toMatchObject({
      resume: { correctionId: 'w1' }, nowMs: NOW,
      target: { soundoffId: 'so1', saName: 'Maria Cruz', kind: 'unpaired_start', at: '2026-05-05T00:00:00.000Z', onDutyNow: false },
    })
    fireEvent.click(screen.getByRole('button', { name: 'close-fix' }))
    expect(screen.queryByTestId('fix-dialog')).toBeNull()
  })

  it('an End target resumes as an orphan_end; a target that is no longer a Start / End cannot be retried (Cancel remains)', () => {
    const { unmount } = renderW([w({ targetType: 'end' })])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(m.dialogProps.at(-1)).toMatchObject({ target: { kind: 'orphan_end' } })
    unmount()
    renderW([w({ targetType: 'day_off' })])
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel request' })).toBeInTheDocument()
  })

  it('Cancel asks first (a dialog, no action yet), then calls cancelWaitingCorrection', async () => {
    m.cancel.mockResolvedValue({ ok: true })
    renderW([w()])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    await dialog()
    expect(m.cancel).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Cancel request'))
    await waitFor(() => expect(m.cancel).toHaveBeenCalledWith({ correctionId: 'w1' }))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('the server\'s error copy for a refused cancel is shown in role="alert"', async () => {
    m.cancel.mockResolvedValue({ error: 'That request has already been handled.' })
    renderW([w()])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    fireEvent.click(await dialogBtn('Cancel request'))
    expect((await screen.findByRole('alert')).textContent).toBe('That request has already been handled.')
  })

  it('Rule S: a REJECTED cancel shows fixed words, leaves a breadcrumb and refreshes once', async () => {
    m.cancel.mockRejectedValue(new Error('Failed to find Server Action SECRET'))
    renderW([w()])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    fireEvent.click(await dialogBtn('Cancel request'))
    expect((await screen.findByRole('alert')).textContent).toBe(CANCEL_REJECTED)
    expect(document.body.textContent).not.toContain('SECRET')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-cancel')
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED cancel with the server unreachable (h34): the fixed words stay, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    m.cancel.mockRejectedValue(new Error('Failed to find Server Action SECRET'))
    renderW([w()])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    fireEvent.click(await dialogBtn('Cancel request'))
    expect((await screen.findByRole('alert')).textContent).toBe(CANCEL_REJECTED)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe(CANCEL_REJECTED)
  })

  it('no waiting requests says so; the highlighted row carries id + ring', () => {
    const { unmount } = renderW([])
    expect(screen.getByText('No waiting requests.')).toBeInTheDocument()
    unmount()
    renderW([w(), w({ id: 'w2', soundoffId: 'so2' })], {}, { highlightId: 'w2' })
    expect(document.getElementById('correction-w2')?.className).toMatch(/ring-2/)
    expect(document.getElementById('correction-w1')?.className).not.toMatch(/ring-2/)
  })
})
