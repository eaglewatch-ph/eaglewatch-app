import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const { snapshot, saveDraft, refresh } = vi.hoisted(() => ({ snapshot: vi.fn(), saveDraft: vi.fn(), refresh: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('../template-snapshot-action', () => ({
  snapshotRosterAsTemplate: (...a: unknown[]) => snapshot(...a),
}))
vi.mock('../actions', () => ({
  saveDARDraft: (...a: unknown[]) => saveDraft(...a),
  submitDAR: vi.fn(),
  requestIdofReview: vi.fn(),
}))
// Heavy children are stubbed; the toolbar, action bar and the confirm dialog are the real thing.
vi.mock('../MatrixLayout', () => ({ MatrixLayout: () => null }))
vi.mock('../GuardViewLayout', () => ({ GuardViewLayout: () => null }))
vi.mock('../HandoverNotesPanel', () => ({ HandoverNotesPanel: () => null }))
vi.mock('../AreaTotals', () => ({ AreaGrandStrip: () => null, AreaGrandFoot: () => null }))
vi.mock('../ManageAreasDrawer', () => ({ ManageAreasDrawer: () => null }))
vi.mock('../UnmannedReasonDialog', () => ({ UnmannedReasonDialog: () => null }))
vi.mock('../ReliefCoverageDialog', () => ({ ReliefCoverageDialog: () => null }))
vi.mock('@/components/dar/DeadlineCountdownBanner', () => ({ DeadlineCountdownBanner: () => null }))
vi.mock('@/components/dar/LateReasonPrompt', () => ({ LateReasonPrompt: () => null }))

import { DARForm } from '../DARForm'

const detachment = {
  id: 'det-1', name: 'Store A', dar_submit_deadline_minutes: 0,
  duty_ds_start: '08:00', duty_ds_end: '20:00', duty_ns_start: '20:00', duty_ns_end: '08:00',
  dc_day_off: null, adc_day_off: null, relief_travel_buffer_minutes: 0, md_bdo_pattern: null,
}
const ui = (canEdit = true) => (
  <DARForm
    detachment={detachment}
    workDate="2026-10-06"
    roster={[]}
    guards={[]}
    handover={[]}
    mismatches={{ ds: 'ok', ns: 'ok' } as never}
    poolUpdatedAtAtLoad={null}
    canEdit={canEdit}
    areas={[]}
    posts={[]}
    detachmentWindows={{ duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }}
    assignments={[]}
    nowMs={Date.parse('2026-10-06T00:00:00Z')}
  />
)
// hidden: true — while the modal is open the page behind it is aria-hidden
const trigger = () => screen.getByRole('button', { name: 'Save as default template', hidden: true })
const open = () => { render(ui()); fireEvent.click(trigger()) }

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  snapshot.mockResolvedValue({ ok: true })
  saveDraft.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DARForm "Save as default template" confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    open()
    expect(await dialog()).toHaveTextContent('Save the current roster as the default template for this detachment?')
    expect(await dialog()).toHaveTextContent('Re-snapshotting overwrites the prior default.')
    expect(await dialogBtn('Save as default')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and leaves an earlier notice alone', async () => {
    open()
    fireEvent.click(await dialogBtn('Save as default'))
    expect(await screen.findByText('Template saved as default.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(trigger)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Template saved as default.')).toBeInTheDocument()
  })

  it('Confirm snapshots this detachment and date once and shows the inline notice (no toast)', async () => {
    open()
    fireEvent.click(await dialogBtn('Save as default'))
    expect(await screen.findByText('Template saved as default.')).toBeInTheDocument()
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(snapshot).toHaveBeenCalledWith('det-1', '2026-10-06')
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('clears a prior error and notice after confirmation, not when the dialog opens', async () => {
    snapshot.mockResolvedValueOnce({ error: 'Nothing to snapshot.' })
    open()
    fireEvent.click(await dialogBtn('Save as default'))
    expect(await screen.findByText('Nothing to snapshot.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(trigger)
    await dialog()
    // opening the dialog again leaves the previous inline error in place
    expect(screen.getByText('Nothing to snapshot.')).toBeInTheDocument()
    fireEvent.click(await dialogBtn('Save as default'))
    expect(await screen.findByText('Template saved as default.')).toBeInTheDocument()
    expect(screen.queryByText('Nothing to snapshot.')).toBeNull()
  })

  it('stays pending on a slow server: buttons disabled, trigger locked, no second call', async () => {
    const slow = deferred<unknown>()
    snapshot.mockReturnValue(slow.promise)
    open()
    fireEvent.click(await dialogBtn('Save as default'))
    const pending = await dialogBtn('Saving…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(trigger()).toBeDisabled()
    await act(async () => { slow.resolve({ ok: true }) })
    expect(await screen.findByText('Template saved as default.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { error } shows it inline, closes, and a retry works', async () => {
    snapshot.mockResolvedValueOnce({ error: 'Forbidden' })
    open()
    fireEvent.click(await dialogBtn('Save as default'))
    expect(await screen.findByText('Forbidden')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Save as default'))
    expect(await screen.findByText('Template saved as default.')).toBeInTheDocument()
    expect(snapshot).toHaveBeenCalledTimes(2)
  })

  it('a rejected call shows a fixed sentence inline, closes, and a retry works', async () => {
    snapshot.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    open()
    fireEvent.click(await dialogBtn('Save as default'))
    expect(await screen.findByText('Save template failed — check your connection and try again. It may already be saved.')).toBeInTheDocument()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Save as default'))
    expect(await screen.findByText('Template saved as default.')).toBeInTheDocument()
    expect(snapshot).toHaveBeenCalledTimes(2)
  })

  it('a NEXT_REDIRECT rejection shows no error and closes the dialog', async () => {
    snapshot.mockRejectedValueOnce(nextRedirect())
    open()
    fireEvent.click(await dialogBtn('Save as default'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('NEXT_REDIRECT')).toBeNull()
    expect(screen.queryByText('Template saved as default.')).toBeNull()
  })

  it('cannot be opened while Save draft is in flight (the trigger shares its pending state)', async () => {
    const slow = deferred<unknown>()
    saveDraft.mockReturnValue(slow.promise)
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(trigger()).toBeDisabled())
    fireEvent.click(trigger())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await act(async () => { slow.resolve({ ok: true }) })
    await clickWhenEnabled(trigger)
    expect(await dialog()).toBeInTheDocument()
  })

  it('Save draft: ok refreshes once', async () => {
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(saveDraft).toHaveBeenCalledTimes(1)
  })

  it('Save draft REJECTS: fixed text, one refresh through the probe, form unlocks', async () => {
    saveDraft.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText('Save draft failed — check your connection and try again. It may already be saved.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled())
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
  })

  it('Save draft REJECTS with the server unreachable: no refresh, the "changes are still here" toast, fixed text stays', async () => {
    ping.setReachable(false)
    saveDraft.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Save draft failed — check your connection and try again. It may already be saved.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled())
  })

  it('a returned { error } after a rejected save (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    saveDraft.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    saveDraft.mockResolvedValueOnce({ error: 'Period is locked.' })
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText('Period is locked.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection from Save draft shows nothing and does not refresh', async () => {
    saveDraft.mockRejectedValueOnce(nextRedirect())
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByText(/Save draft failed/)).toBeNull()
  })

  it('is not offered without the manhour edit right', () => {
    render(ui(false))
    expect(screen.queryByRole('button', { name: 'Save as default template' })).toBeNull()
  })
})
