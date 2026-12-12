import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const { refresh, ack, publish } = vi.hoisted(() => ({ refresh: vi.fn(), ack: vi.fn(), publish: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const ACK_REJECTED = 'Acknowledge failed — check your connection and try again. It may already be acknowledged.'
const PUBLISH_REJECTED = 'Publish failed — check your connection and try again. It may already be published.'
vi.mock('next/link', () => ({ default: (p: { href: string; children: React.ReactNode }) => <a href={p.href}>{p.children}</a> }))
vi.mock('../actions', () => ({
  resolveBioViolation: vi.fn(),
  bulkAcknowledgeClean: (...a: unknown[]) => ack(...a),
  publishViolations: (...a: unknown[]) => publish(...a),
  rerunReconciliation: vi.fn(),
}))
vi.mock('../export-action', () => ({ exportCrosscheckXlsx: vi.fn(), exportCrosscheckPdf: vi.fn() }))
vi.mock('../CrosscheckDrilldown', () => ({ CrosscheckDrilldown: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

import ReconcileQueue from '../ReconcileQueue'

const batch = {
  id: 'batch-1', detachment_id: null, period_start: '2026-09-01', period_end: '2026-09-15', status: 'ready' as const,
  row_count: 10, dedup_event_count: 8, violation_count: 0, unmapped_count: 0, detachments: { name: 'Site A' },
}
const renderQueue = (over: Partial<{ status: string; canEdit: boolean }> = {}) =>
  render(
    <ReconcileQueue
      batch={{ ...batch, status: (over.status ?? 'ready') as 'ready' }}
      violations={[]} unmapped={[]} canEdit={over.canEdit ?? true}
      nowMs={Date.parse('2026-09-16T00:00:00Z')}
    />,
  )

const ackTrigger = () => screen.getByRole('button', { name: 'Acknowledge all clean' })
// While a dialog is open the page behind it is aria-hidden, so look it up with hidden:true.
const ackTriggerBehind = () => screen.getByRole('button', { name: 'Acknowledge all clean', hidden: true })
const publishTriggerBehind = () => screen.getByRole('button', { name: 'Publish batch', hidden: true })
const publishTrigger = () => screen.getByRole('button', { name: 'Publish batch' })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  ack.mockResolvedValue({ ok: true, data: { count: 7 } })
  publish.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('ReconcileQueue "Acknowledge all clean" confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    renderQueue()
    fireEvent.click(ackTrigger())
    // No number in the title: the clean-guard count only exists server-side (the page does not load every
    // guard in the batch), so the prompt must not state one. The server's count is toasted after the run.
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent(/^Acknowledge all clean rows\?$/)
    expect(dlg).not.toHaveTextContent(/\d/)
    expect(await dialogBtn('Acknowledge')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(ack).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(ack).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Confirm acknowledges the batch once, toasts the SERVER count and refreshes once', async () => {
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Acknowledged 7 clean rows'))
    expect(ack).toHaveBeenCalledTimes(1)
    expect(ack).toHaveBeenCalledWith('batch-1')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('uses the singular for one clean row', async () => {
    ack.mockResolvedValueOnce({ ok: true, data: { count: 1 } })
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Acknowledged 1 clean row'))
  })

  it('a server count of 0 is a no-op: info toast, no success toast', async () => {
    ack.mockResolvedValueOnce({ ok: true, data: { count: 0 } })
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('No clean rows to acknowledge'))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call, other actions locked', async () => {
    const slow = deferred<unknown>()
    ack.mockReturnValue(slow.promise)
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    const pending = await dialogBtn('Acknowledging…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(ack).toHaveBeenCalledTimes(1)
    expect(publishTriggerBehind()).toBeDisabled()
    slow.resolve({ ok: true, data: { count: 2 } })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Acknowledged 2 clean rows'))
  })

  it('a returned { ok:false } toasts the error (no alert), closes, does not refresh, and a retry works', async () => {
    ack.mockResolvedValueOnce({ ok: false, error: 'Not authenticated.' })
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not authenticated.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.alert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(ackTrigger)
    await clickWhenEnabled(confirmBtn('Acknowledge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Acknowledged 7 clean rows'))
    expect(ack).toHaveBeenCalledTimes(2)
  })

  it('a rejected call toasts the fixed sentence (never the caught text), records it, re-reads once, closes, and a retry works', async () => {
    ack.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ACK_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to find Server Action'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'biometrics-reconcile:acknowledge-clean')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)
    await clickWhenEnabled(ackTrigger)
    await clickWhenEnabled(confirmBtn('Acknowledge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Acknowledged 7 clean rows'))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    ack.mockRejectedValueOnce(nextRedirect())
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a read-only viewer has no trigger to open the dialog', () => {
    renderQueue({ canEdit: false })
    expect(screen.queryByRole('button', { name: 'Acknowledge all clean' })).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})

describe('ReconcileQueue "Publish batch" confirmation', () => {
  it('dims like its sibling buttons when disabled (disabled:opacity-50)', () => {
    renderQueue()
    expect(publishTrigger().className).toContain('disabled:opacity-50')
    expect(ackTrigger().className).toContain('disabled:opacity-50')
  })

  it('the per-row Ack and Exempt buttons dim when disabled too', () => {
    const violation = {
      id: 'v-1', work_date: '2026-09-02', shift: 'DS' as const, violation_type: 'late_in', violation_data: {},
      status: 'pending' as const, ias_id: null, guard_id: 'g-1',
      employees: { full_name: 'Juan Cruz', guard_code: 'G001', position: null },
      supervisor_response: null, supervisor_responded_at: null,
    }
    render(
      <ReconcileQueue
        batch={batch} violations={[violation]} unmapped={[]} canEdit
        nowMs={Date.parse('2026-09-16T00:00:00Z')}
      />,
    )
    expect(screen.getByRole('button', { name: 'Ack' }).className).toContain('disabled:opacity-50')
    expect(screen.getByRole('button', { name: 'Exempt' }).className).toContain('disabled:opacity-50')
  })

  it('opens an in-app alertdialog with the full consequence text, never window.confirm, and does nothing yet', async () => {
    renderQueue()
    fireEvent.click(publishTrigger())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Publish this batch?')
    expect(dlg).toHaveTextContent('Once published, the violations become read-only and propagate to discipline-cases.')
    expect(await dialogBtn('Publish')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    renderQueue()
    fireEvent.click(publishTrigger())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(publish).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Confirm publishes the batch once, toasts and refreshes once', async () => {
    renderQueue()
    fireEvent.click(publishTrigger())
    fireEvent.click(await dialogBtn('Publish'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Batch published'))
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith('batch-1')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call, other actions locked', async () => {
    const slow = deferred<unknown>()
    publish.mockReturnValue(slow.promise)
    renderQueue()
    fireEvent.click(publishTrigger())
    fireEvent.click(await dialogBtn('Publish'))
    const pending = await dialogBtn('Publishing…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(ackTriggerBehind()).toBeDisabled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Batch published'))
  })

  it('a returned { ok:false } toasts the error (no alert), closes, does not refresh, and a retry works', async () => {
    publish.mockResolvedValueOnce({ ok: false, error: 'Batch not found.' })
    renderQueue()
    fireEvent.click(publishTrigger())
    fireEvent.click(await dialogBtn('Publish'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Batch not found.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.alert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(publishTrigger)
    await clickWhenEnabled(confirmBtn('Publish'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Batch published'))
    expect(publish).toHaveBeenCalledTimes(2)
  })

  it('a rejected call toasts the fixed sentence (never the caught text), records it, re-reads once, closes, and a retry works', async () => {
    publish.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderQueue()
    fireEvent.click(publishTrigger())
    fireEvent.click(await dialogBtn('Publish'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PUBLISH_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to find Server Action'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'biometrics-reconcile:publish')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)
    await clickWhenEnabled(publishTrigger)
    await clickWhenEnabled(confirmBtn('Publish'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Batch published'))
  })

  it('a rejected Acknowledge with the server unreachable keeps the fixed text, shows the connection toast and does not refresh', async () => {
    ping.setReachable(false)
    ack.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ACK_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected Publish with the server unreachable keeps the fixed text, shows the connection toast and does not refresh', async () => {
    ping.setReachable(false)
    publish.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderQueue()
    fireEvent.click(publishTrigger())
    fireEvent.click(await dialogBtn('Publish'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PUBLISH_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned { ok:false } after a rejected Publish (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    publish.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderQueue()
    fireEvent.click(publishTrigger())
    fireEvent.click(await dialogBtn('Publish'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    publish.mockResolvedValueOnce({ ok: false, error: 'Batch not found.' })
    await clickWhenEnabled(publishTrigger)
    await clickWhenEnabled(confirmBtn('Publish'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Batch not found.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    publish.mockRejectedValueOnce(nextRedirect())
    renderQueue()
    fireEvent.click(publishTrigger())
    fireEvent.click(await dialogBtn('Publish'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('does not open already "Publishing…" because Acknowledge ran first', async () => {
    renderQueue()
    fireEvent.click(ackTrigger())
    fireEvent.click(await dialogBtn('Acknowledge'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Acknowledged 7 clean rows'))
    await clickWhenEnabled(publishTrigger)
    expect(await dialogBtn('Publish')).toBeEnabled()
  })

  it('is not offered on a batch that is not ready', () => {
    renderQueue({ status: 'published' })
    expect(screen.queryByRole('button', { name: 'Publish batch' })).toBeNull()
  })
})
