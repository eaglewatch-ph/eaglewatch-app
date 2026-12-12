import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import type { InspectionConfig } from '@/lib/post-inspections/types'

// updateInspectionConfig no longer revalidatePath; GeneralCard.run is the one repaint.
// One guarded UPDATE, so a returned { error } wrote nothing (x0) EXCEPT the stale-token
// conflict ("Another admin edited this…"): the client's updated_at is stale and every retry
// fails until a repaint, so that return repaints x1. A rejection repaints x1. Success x1.
const { update, refresh, breadcrumb, toastError } = vi.hoisted(() => ({
  update: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../actions', () => ({ updateInspectionConfig: update }))

import GeneralCard from '../GeneralCard'

const MSG = 'Update failed — check your connection and try again. The setting may already be saved.'
const STALE = 'Another admin edited this. Refresh and try again.'
const CONFIG: InspectionConfig = {
  id: 'cfg-1', detachment_id: 'det-1', enabled: false, target_pct: 80,
  distance_threshold_m: 200, backfill_min_count: 5, backfill_window_min: 20, backfill_near_end_min: 45,
  round_windows_rev: 7,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
}

function renderCard() {
  render(<GeneralCard config={CONFIG} canEdit />)
}
// Change the target and press its Save (the call site the settlement cells go through).
async function saveTarget() {
  fireEvent.change(screen.getByLabelText('Compliance target %'), { target: { value: '90' } })
  fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
  expect(update).toHaveBeenCalledWith('cfg-1', { target_pct: 90 }, CONFIG.updated_at)
}
// Wait for the transition to settle (control re-enabled) before asserting a count.
const settled = () => waitFor(() => expect(screen.getByLabelText('Compliance target %')).toBeEnabled())

beforeEach(() => { vi.clearAllMocks() })

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('GeneralCard — call sites pass the right action + args', () => {
  it('enabled switch -> updateInspectionConfig(id, { enabled }, updated_at)', async () => {
    update.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.click(screen.getByRole('switch'))
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    expect(update).toHaveBeenCalledWith('cfg-1', { enabled: true }, CONFIG.updated_at)
    await settled()
  })

  it('target Save -> updateInspectionConfig(id, { target_pct }, updated_at)', async () => {
    update.mockResolvedValue({ ok: true })
    renderCard()
    await saveTarget()
    await settled()
  })

  it('Save detectors -> updateInspectionConfig(id, the four thresholds, updated_at)', async () => {
    update.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.change(screen.getByLabelText('Distance (m)'), { target: { value: '300' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save detectors' }))
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    expect(update).toHaveBeenCalledWith('cfg-1', {
      distance_threshold_m: 300, backfill_min_count: 5, backfill_window_min: 20, backfill_near_end_min: 45,
    }, CONFIG.updated_at)
    await settled()
  })
})

// A stale conflict repaints with the other admin's values and a fresh updated_at. The inputs are
// seeded once, so without a re-seed the user would see "dirty" inputs holding the OLD values and one
// click on Save detectors would overwrite the other admin's change with the fresh token.
describe('GeneralCard — follows the server after a stale conflict', () => {
  it('rerender with a new config (new updated_at): all five inputs and the token follow', async () => {
    update.mockResolvedValue({ error: STALE, stale: true })
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    await saveTarget()
    await settled()
    const NEXT: InspectionConfig = {
      ...CONFIG, target_pct: 70, distance_threshold_m: 350, backfill_min_count: 7, backfill_window_min: 30,
      backfill_near_end_min: 60, updated_at: '2026-10-09T00:00:00Z',
    }
    rerender(<GeneralCard config={NEXT} canEdit />)
    expect(screen.getByLabelText('Compliance target %')).toHaveValue(70)
    expect(screen.getByLabelText('Distance (m)')).toHaveValue(350)
    expect(screen.getByLabelText('Bunched count')).toHaveValue(7)
    expect(screen.getByLabelText('Within (min)')).toHaveValue(30)
    expect(screen.getByLabelText('Near end (min)')).toHaveValue(60)
    // nothing dirty: the old values cannot be saved over the other admin's change
    expect(screen.getByRole('button', { name: 'Save detectors' })).toBeDisabled()
    // the next save carries the fresh token
    update.mockClear()
    update.mockResolvedValue({ ok: true })
    fireEvent.change(screen.getByLabelText('Distance (m)'), { target: { value: '400' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save detectors' }))
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    expect(update).toHaveBeenCalledWith('cfg-1', {
      distance_threshold_m: 400, backfill_min_count: 7, backfill_window_min: 30, backfill_near_end_min: 60,
    }, '2026-10-09T00:00:00Z')
  })

  it('a rerender with the same config keeps an unsaved draft', () => {
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    fireEvent.change(screen.getByLabelText('Distance (m)'), { target: { value: '999' } })
    rerender(<GeneralCard config={{ ...CONFIG }} canEdit />)
    expect(screen.getByLabelText('Distance (m)')).toHaveValue(999)
  })
})

// The remount is gone: a refresh that brings a new row token reconciles each field. A field that still equals the
// previous server value follows the server; a dirty field keeps the user's draft; only a stale-conflict return
// drops every draft (the other admin's values replace them).
describe('GeneralCard — per-field reconciliation', () => {
  const NEXT = (over: Partial<InspectionConfig>): InspectionConfig => ({ ...CONFIG, updated_at: '2026-10-09T00:00:00Z', ...over })
  const dist = () => screen.getByLabelText('Distance (m)')
  const target = () => screen.getByLabelText('Compliance target %')

  it('saving one section keeps the other section\'s unsaved draft', async () => {
    update.mockResolvedValue({ ok: true })
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    fireEvent.change(dist(), { target: { value: '300' } })           // dirty, never saved
    await saveTarget()
    await settled()
    rerender(<GeneralCard config={NEXT({ target_pct: 90 })} canEdit />)   // the save's refresh
    expect(dist()).toHaveValue(300)
    expect(target()).toHaveValue(90)
    expect(screen.getByRole('button', { name: 'Save detectors' })).toBeEnabled()
  })

  it('toggling Inspections enabled keeps the detector drafts', async () => {
    update.mockResolvedValue({ ok: true })
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    fireEvent.change(dist(), { target: { value: '300' } })
    fireEvent.change(screen.getByLabelText('Near end (min)'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('switch'))
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    await settled()
    rerender(<GeneralCard config={NEXT({ enabled: true })} canEdit />)
    expect(screen.getByRole('switch')).toBeChecked()
    expect(dist()).toHaveValue(300)
    expect(screen.getByLabelText('Near end (min)')).toHaveValue(50)
  })

  it('keyboard focus stays on the switch and on the Save button across the refresh', async () => {
    update.mockResolvedValue({ ok: true })
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    const sw = screen.getByRole('switch')
    sw.focus()
    fireEvent.click(sw)
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    await settled()
    rerender(<GeneralCard config={NEXT({ enabled: true })} canEdit />)
    expect(document.activeElement).toBe(screen.getByRole('switch'))
    fireEvent.change(target(), { target: { value: '90' } })
    const save = screen.getAllByRole('button', { name: 'Save' })[0]
    save.focus()
    rerender(<GeneralCard config={{ ...NEXT({ enabled: true }), updated_at: '2026-10-10T00:00:00Z', distance_threshold_m: 260 }} canEdit />)
    expect(document.activeElement).toBe(screen.getAllByRole('button', { name: 'Save' })[0])
  })

  it('a field that is not dirty follows another admin\'s change; a dirty one does not', () => {
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    fireEvent.change(target(), { target: { value: '55' } })           // dirty
    rerender(<GeneralCard config={NEXT({ distance_threshold_m: 350, backfill_min_count: 8, target_pct: 70 })} canEdit />)
    expect(dist()).toHaveValue(350)
    expect(screen.getByLabelText('Bunched count')).toHaveValue(8)
    expect(target()).toHaveValue(55)
  })

  it('the concurrency token follows the server even when every field is dirty', async () => {
    update.mockResolvedValue({ ok: true })
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    fireEvent.change(dist(), { target: { value: '300' } })
    rerender(<GeneralCard config={NEXT({ enabled: true })} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Save detectors' }))
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    expect(update.mock.calls[0][2]).toBe('2026-10-09T00:00:00Z')
  })

  it('after a stale conflict EVERY field follows the next config, drafts included', async () => {
    update.mockResolvedValue({ error: STALE, stale: true })
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    fireEvent.change(dist(), { target: { value: '300' } })           // a draft the conflict must drop
    await saveTarget()                                               // target draft 90 -> stale
    await settled()
    rerender(<GeneralCard config={NEXT({ target_pct: 70, distance_threshold_m: 350 })} canEdit />)
    expect(target()).toHaveValue(70)
    expect(dist()).toHaveValue(350)
    expect(screen.getByRole('button', { name: 'Save detectors' })).toBeDisabled()
  })

  it('without a stale return, a later refresh does not drop drafts', async () => {
    update.mockResolvedValue({ error: 'Target must be between 1 and 100.' })
    const { rerender } = render(<GeneralCard config={CONFIG} canEdit />)
    fireEvent.change(dist(), { target: { value: '300' } })
    await saveTarget()
    await settled()
    rerender(<GeneralCard config={NEXT({ target_pct: 70 })} canEdit />)
    expect(dist()).toHaveValue(300)
    expect(target()).toHaveValue(90)
  })
})

describe('GeneralCard — one render per click', () => {
  it('success: refresh x1, no error toast', async () => {
    update.mockResolvedValue({ ok: true })
    renderCard()
    await saveTarget()
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastError).not.toHaveBeenCalled()
  })

  it('returned { error } (non-W, nothing written): error toast, refresh x0', async () => {
    update.mockResolvedValue({ error: 'Target must be between 1 and 100.' })
    renderCard()
    await saveTarget()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Target must be between 1 and 100.'))
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the flag, not the message text, decides the repaint: same message without stale: refresh x0', async () => {
    update.mockResolvedValue({ error: STALE })
    renderCard()
    await saveTarget()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(STALE))
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned { error, stale: true }: error toast + refresh x1 (client updated_at is stale)', async () => {
    update.mockResolvedValue({ error: STALE, stale: true })
    renderCard()
    await saveTarget()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(STALE))
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, control re-enabled', async () => {
    update.mockRejectedValue(new Error('socket hang up'))
    renderCard()
    await saveTarget()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG))
    expect(JSON.stringify(toastError.mock.calls)).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'post-inspections:config-update')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    update.mockRejectedValue(new Error('socket hang up'))
    renderCard()
    await saveTarget()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG))
    expect(JSON.stringify(toastError.mock.calls)).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'post-inspections:config-update')
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything())
  })

  it('rejects: the inputs stay locked until the recovery probe settles, then re-enable (the refresh runs inside the transition)', async () => {
    let release: () => void = () => {}
    ping.fetch.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ ok: true, status: 204 } as Response) }))
    update.mockRejectedValue(new Error('socket hang up'))
    renderCard()
    await saveTarget()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(MSG))
    await waitFor(() => expect(ping.fetch).toHaveBeenCalledTimes(1))
    await settleProbes()
    // The probe is unresolved: the refresh has not landed, so an edit typed now would be overwritten by the reseed. Still locked.
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Compliance target %')).toBeDisabled()
    expect(screen.getByLabelText('Distance (m)')).toBeDisabled()
    release()
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByLabelText('Distance (m)')).toBeEnabled()
  })
})
