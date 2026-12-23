import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

// setDrainOverride / clearDrainOverride no longer revalidatePath: handleSave / handleClear are
// the one repaint. Each action is a single statement, so a returned { ok:false } wrote nothing
// (x0); success x1; a rejection may follow a committed write (lost response): x1.
const { setOverride, clearOverride, refresh, breadcrumb } = vi.hoisted(() => ({
  setOverride: vi.fn(),
  clearOverride: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ setDrainOverride: setOverride, clearDrainOverride: clearOverride }))

import { DrainCalibrationClient } from '../DrainCalibrationClient'
import type { ResolvedDrainThresholds } from '@/lib/experience/drain'
import type { RecalResult } from '@/lib/experience/recalibrate'

const SAVE_MSG = 'Save failed — check your connection and try again. The override may already be saved.'
const CLEAR_MSG = 'Clear failed — check your connection and try again. The override may already be cleared.'

const resolved: ResolvedDrainThresholds = {
  thresholds: { warn: -100, danger: -200 },
  source: 'manual',
  calibrated: false,
  calibratedAt: null,
  override: { warn: -100, danger: -200, setAt: '2026-10-01T00:00:00.000Z' },
}
const preview: RecalResult = { updated: false, reason: 'insufficient-organic-months', monthsAvailable: 1 }

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { resetSafeRefresh(); vi.unstubAllGlobals() })

function renderClient() {
  render(<RefreshGate><DrainCalibrationClient canEdit resolved={resolved} preview={preview} trailing30dNet={-10} minOrganicMonths={6} /></RefreshGate>)
}

// A second Save / Clear while the refreshed override is in flight would write against the stale override: the form stays locked until it lands,
// which holds only when the refresh runs inside the form's transition (an ok and a rejected call both repaint).
describe.each([
  ['save', setOverride, () => screen.getByRole('button', { name: 'Save override' })],
  ['clear', clearOverride, () => screen.getByRole('button', { name: 'Clear override' })],
])('DrainCalibrationClient %s keeps the form locked until the refreshed override lands', (_name, action, btn) => {
  it.each(['ok', 'rejects'])('%s', async (kind) => {
    if (kind === 'ok') action.mockResolvedValue({ ok: true })
    else action.mockRejectedValue(new Error('socket hang up'))
    const gate = holdNextRefresh(refresh)
    renderClient()
    fireEvent.click(btn())
    await gate.started()
    expect(action).toHaveBeenCalledTimes(1)
    expect(btn()).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(btn()).toBeEnabled())
  })
})
const saveBtn = () => screen.getByRole('button', { name: 'Save override' })
const clearBtn = () => screen.getByRole('button', { name: 'Clear override' })
const settled = (btn: () => HTMLElement) => waitFor(() => expect(btn()).toBeEnabled())

describe('DrainCalibrationClient handleSave — one render per click', () => {
  async function clickSave() {
    fireEvent.click(saveBtn())
    await waitFor(() => expect(setOverride).toHaveBeenCalledTimes(1))
    expect(setOverride).toHaveBeenCalledWith({ warn: -100, danger: -200 })
  }

  it('success: refresh x1, no error', async () => {
    setOverride.mockResolvedValue({ ok: true })
    renderClient()
    await clickSave()
    await settled(saveBtn)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/failed/i)).toBeNull()
  })

  it('returned { ok:false } (nothing written): error shown, refresh x0', async () => {
    setOverride.mockResolvedValue({ ok: false, error: 'Could not save the override. Please try again.' })
    renderClient()
    await clickSave()
    await screen.findByText('Could not save the override. Please try again.')
    await settled(saveBtn)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, control re-enabled', async () => {
    setOverride.mockRejectedValue(new Error('socket hang up'))
    renderClient()
    await clickSave()
    await screen.findByText(SAVE_MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'drain-calibration:save')
    await settled(saveBtn)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects with the server unreachable: no refresh, the connection toast says the edits are still here, the failure text stays', async () => {
    ping.setReachable(false)
    setOverride.mockRejectedValue(new Error('socket hang up'))
    renderClient()
    await clickSave()
    await screen.findByText(SAVE_MSG)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled(saveBtn)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(SAVE_MSG)).toBeTruthy()
  })

  it('a returned { ok:false } after an unreachable rejection runs the refresh the rejection owed', async () => {
    ping.setReachable(false)
    setOverride.mockRejectedValueOnce(new Error('socket hang up'))
    renderClient()
    await clickSave()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled(saveBtn)
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    setOverride.mockResolvedValueOnce({ ok: false, error: 'Could not save the override. Please try again.' })
    fireEvent.click(saveBtn())
    await screen.findByText('Could not save the override. Please try again.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('client validation failure: action not called, refresh x0', async () => {
    renderClient()
    fireEvent.change(document.getElementById('drain-warn')!, { target: { value: '5' } })
    fireEvent.click(saveBtn())
    await screen.findAllByText(/The warning level must be below zero/)
    expect(setOverride).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('DrainCalibrationClient handleClear — one render per click', () => {
  async function clickClear() {
    fireEvent.click(clearBtn())
    await waitFor(() => expect(clearOverride).toHaveBeenCalledTimes(1))
    expect(clearOverride).toHaveBeenCalledWith()
  }

  it('success: refresh x1, no error', async () => {
    clearOverride.mockResolvedValue({ ok: true })
    renderClient()
    await clickClear()
    await settled(clearBtn)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/failed/i)).toBeNull()
  })

  it('returned { ok:false } (nothing written): error shown, refresh x0', async () => {
    clearOverride.mockResolvedValue({ ok: false, error: 'Could not clear the override. Please try again.' })
    renderClient()
    await clickClear()
    await screen.findByText('Could not clear the override. Please try again.')
    await settled(clearBtn)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('rejects with the server unreachable: no refresh, the connection toast shows, the failure text stays', async () => {
    ping.setReachable(false)
    clearOverride.mockRejectedValue(new Error('socket hang up'))
    renderClient()
    await clickClear()
    await screen.findByText(CLEAR_MSG)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled(clearBtn)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(CLEAR_MSG)).toBeTruthy()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, control re-enabled', async () => {
    clearOverride.mockRejectedValue(new Error('socket hang up'))
    renderClient()
    await clickClear()
    await screen.findByText(CLEAR_MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'drain-calibration:clear')
    await settled(clearBtn)
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

// The two override inputs are seeded once from the resolved thresholds, and router.refresh() does
// not remount them. After "Clear override" succeeds the refresh brings an override-free `resolved`:
// the inputs must follow it instead of still showing the cleared override values.
describe('DrainCalibrationClient — inputs follow the server', () => {
  const cleared: ResolvedDrainThresholds = {
    thresholds: { warn: -120, danger: -240 }, source: 'default', calibrated: false, calibratedAt: null, override: null,
  }
  const warnInput = () => screen.getByLabelText('Warning level (years lost in 30 days)')
  const dangerInput = () => screen.getByLabelText('Serious level (years lost in 30 days)')

  it('rerender with the override cleared: both inputs show the effective thresholds', () => {
    const { rerender } = render(<DrainCalibrationClient canEdit resolved={resolved} preview={preview} trailing30dNet={-10} minOrganicMonths={6} />)
    expect(warnInput()).toHaveValue(-100)
    expect(dangerInput()).toHaveValue(-200)
    rerender(<DrainCalibrationClient canEdit resolved={cleared} preview={preview} trailing30dNet={-10} minOrganicMonths={6} />)
    expect(warnInput()).toHaveValue(-120)
    expect(dangerInput()).toHaveValue(-240)
  })

  it('rerender with a different override (another admin saved): the inputs follow', () => {
    const { rerender } = render(<DrainCalibrationClient canEdit resolved={resolved} preview={preview} trailing30dNet={-10} minOrganicMonths={6} />)
    rerender(<DrainCalibrationClient canEdit preview={preview} trailing30dNet={-10} minOrganicMonths={6}
      resolved={{ ...resolved, thresholds: { warn: -150, danger: -300 }, override: { warn: -150, danger: -300, setAt: '2026-10-02T00:00:00.000Z' } }} />)
    expect(warnInput()).toHaveValue(-150)
    expect(dangerInput()).toHaveValue(-300)
  })

  it('rerender where only the danger value changed: the inputs follow', () => {
    const { rerender } = render(<DrainCalibrationClient canEdit resolved={resolved} preview={preview} trailing30dNet={-10} minOrganicMonths={6} />)
    rerender(<DrainCalibrationClient canEdit preview={preview} trailing30dNet={-10} minOrganicMonths={6}
      resolved={{ ...resolved, thresholds: { warn: -100, danger: -260 }, override: { warn: -100, danger: -260, setAt: '2026-10-02T00:00:00.000Z' } }} />)
    expect(warnInput()).toHaveValue(-100)
    expect(dangerInput()).toHaveValue(-260)
  })

  it('rerender with the same override keeps an unsaved draft', () => {
    const { rerender } = render(<DrainCalibrationClient canEdit resolved={resolved} preview={preview} trailing30dNet={-10} minOrganicMonths={6} />)
    fireEvent.change(warnInput(), { target: { value: '-55' } })
    rerender(<DrainCalibrationClient canEdit resolved={{ ...resolved }} preview={preview} trailing30dNet={-20} minOrganicMonths={6} />)
    expect(warnInput()).toHaveValue(-55)
  })
})

// The remount is gone (per-field reconciliation): a refresh that brings new props must not wipe the handler's
// message, move the keyboard focus, or drop an unsaved draft in the field the user is editing.
describe('DrainCalibrationClient — a refresh keeps the message, the focus and dirty drafts', () => {
  const other: ResolvedDrainThresholds = {
    thresholds: { warn: -150, danger: -300 }, source: 'manual', calibrated: false, calibratedAt: null,
    override: { warn: -150, danger: -300, setAt: '2026-10-02T00:00:00.000Z' },
  }
  const warnInput = () => screen.getByLabelText('Warning level (years lost in 30 days)')
  const dangerInput = () => screen.getByLabelText('Serious level (years lost in 30 days)')
  const ui = (r: ResolvedDrainThresholds) => <DrainCalibrationClient canEdit resolved={r} preview={preview} trailing30dNet={-10} minOrganicMonths={6} />

  it('a rejected-but-landed save: the "may already be saved" message survives the refreshed props', async () => {
    setOverride.mockRejectedValue(new Error('socket hang up'))
    const { rerender } = render(ui(resolved))
    fireEvent.click(saveBtn())
    await screen.findByText(SAVE_MSG)
    await settled(saveBtn)
    rerender(ui(other))                                // the refresh the rejection triggered, carrying the landed override
    expect(screen.getByText(SAVE_MSG)).toBeTruthy()
    expect(warnInput()).toHaveValue(-150)
  })

  it('a rejected clear: the "may already be cleared" message survives the refreshed props', async () => {
    clearOverride.mockRejectedValue(new Error('socket hang up'))
    const cleared: ResolvedDrainThresholds = {
      thresholds: { warn: -120, danger: -240 }, source: 'default', calibrated: false, calibratedAt: null, override: null,
    }
    const { rerender } = render(ui(resolved))
    fireEvent.click(clearBtn())
    await screen.findByText(CLEAR_MSG)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save override' })).toBeEnabled())
    rerender(ui(cleared))
    expect(screen.getByText(CLEAR_MSG)).toBeTruthy()
  })

  it('keyboard focus stays on the Save button across the refresh', async () => {
    setOverride.mockResolvedValue({ ok: true })
    const { rerender } = render(ui(resolved))
    saveBtn().focus()
    fireEvent.click(saveBtn())
    await settled(saveBtn)
    rerender(ui(other))
    expect(document.activeElement).toBe(saveBtn())
  })

  it('a dirty field keeps its draft while an untouched one follows the server', () => {
    const { rerender } = render(ui(resolved))
    fireEvent.change(warnInput(), { target: { value: '-55' } })
    rerender(ui(other))
    expect(warnInput()).toHaveValue(-55)
    expect(dangerInput()).toHaveValue(-300)
  })
})
