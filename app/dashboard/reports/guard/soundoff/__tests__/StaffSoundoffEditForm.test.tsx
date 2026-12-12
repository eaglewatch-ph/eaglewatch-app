// The staff reason form of the Sound-off edit page: it calls editGuardSoundoffWithReason (never the guard form's action), with the
// same reason codes as the DMC card, shows the action's error / warning, and keeps the "cover" note for a covering supervisor.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }))
const editGuardSoundoffWithReason = vi.fn()
vi.mock('../actions', () => ({
  editGuardSoundoffWithReason: (...a: unknown[]) => editGuardSoundoffWithReason(...a),
  updateGuardSoundoff: vi.fn(),
}))

import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import StaffSoundoffEditForm from '../[id]/edit/StaffSoundoffEditForm'

const base = {
  id: 'so-1', type: 'end', initialShift: 'NS', initialHours: 8,
  submittedAt: '2026-10-01T00:00:00.000Z', updatedAt: null, guardName: 'Juan Dela Cruz', detachmentName: 'Store One',
  right: 'own-site' as const, auditHistory: [],
}
const save = () => screen.getByRole('button', { name: /save changes/i })

beforeEach(() => { stubPing(); editGuardSoundoffWithReason.mockResolvedValue({ ok: true }) })
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('StaffSoundoffEditForm', () => {
  it('saves hours + shift + reason through editGuardSoundoffWithReason, then returns to the list with the saved flash', async () => {
    render(<StaffSoundoffEditForm {...base} />)
    fireEvent.change(screen.getByLabelText('Hours rendered'), { target: { value: '9.5' } })
    fireEvent.change(screen.getByLabelText('Shift'), { target: { value: 'DS' } })
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'schedule_change' } })
    fireEvent.click(save())
    await waitFor(() => expect(editGuardSoundoffWithReason).toHaveBeenCalledTimes(1))
    expect(editGuardSoundoffWithReason).toHaveBeenCalledWith({
      soundoffId: 'so-1', hoursRendered: 9.5, shift: 'DS', reasonCode: 'schedule_change', reasonDetail: null,
      expected: { shift: 'NS', hours: 8 }, // R6-B2: what the form loaded, not what was typed
    }, '/dashboard/reports/guard/soundoff')
    await waitFor(() => expect(push).toHaveBeenCalledWith('/dashboard/reports/guard/soundoff?flash=saved'))
  })

  it('a Start has no hours field; a Day-Off has neither hours nor shift (shift null)', async () => {
    const { unmount } = render(<StaffSoundoffEditForm {...base} type="start" initialHours={null} />)
    expect(screen.queryByLabelText('Hours rendered')).toBeNull()
    expect(screen.getByLabelText('Shift')).toBeInTheDocument()
    unmount()
    render(<StaffSoundoffEditForm {...base} type="day_off" initialShift="" initialHours={null} />)
    expect(screen.queryByLabelText('Shift')).toBeNull()
    fireEvent.click(save())
    await waitFor(() => expect(editGuardSoundoffWithReason).toHaveBeenCalled())
    expect(editGuardSoundoffWithReason.mock.calls[0][0]).toMatchObject({ shift: null, hoursRendered: null })
  })

  it('"Other" needs a description and hours must be 0-48: nothing is sent', () => {
    render(<StaffSoundoffEditForm {...base} />)
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'other' } })
    fireEvent.click(save())
    expect(screen.getByRole('alert')).toHaveTextContent('Please describe the reason.')
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'forgot' } })
    fireEvent.change(screen.getByLabelText('Hours rendered'), { target: { value: '60' } })
    fireEvent.click(save())
    expect(screen.getByRole('alert')).toHaveTextContent('Hours must be between 0 and 48.')
    expect(editGuardSoundoffWithReason).not.toHaveBeenCalled()
  })

  it('shows the action\'s refusal and stays on the page', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ error: "You can't change this sound-off." })
    render(<StaffSoundoffEditForm {...base} />)
    fireEvent.click(save())
    expect(await screen.findByRole('alert')).toHaveTextContent("You can't change this sound-off.")
    expect(push).not.toHaveBeenCalled()
  })

  it('a saved-but-DTR-unchanged warning is shown and the page is NOT left', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ ok: true, warning: 'The sound-off was saved, but the DTR cell was hand-edited.' })
    render(<StaffSoundoffEditForm {...base} />)
    fireEvent.click(save())
    expect(await screen.findByRole('status')).toHaveTextContent('hand-edited')
    expect(push).not.toHaveBeenCalled()
  })

  it('a rejected action shows fixed retry text, never the exception text', async () => {
    editGuardSoundoffWithReason.mockRejectedValue(new Error('internal stack detail'))
    render(<StaffSoundoffEditForm {...base} />)
    fireEvent.click(save())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Save failed/)))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('internal stack detail'))
  })

  it('a covering supervisor sees the cover note (edit, not delete); an own-site SA does not', () => {
    const { unmount } = render(<StaffSoundoffEditForm {...base} right="cover" />)
    expect(screen.getByText(/You are covering this store/)).toBeInTheDocument()
    unmount()
    render(<StaffSoundoffEditForm {...base} right="own-site" />)
    expect(screen.queryByText(/You are covering this store/)).toBeNull()
  })

  it('lists the edit history', () => {
    render(<StaffSoundoffEditForm {...base} auditHistory={[{
      id: 'a1', auditedAt: '2026-10-02T01:00:00.000Z', priorType: 'end', priorShift: 'NS', priorHours: 7,
      reasonCode: 'forgot', reasonDetail: null, editorName: 'Maria SA',
    }]} />)
    expect(screen.getByText('Edit history')).toBeInTheDocument()
    expect(screen.getByText('by Maria SA')).toBeInTheDocument()
  })

  // R1-B8: newer props from a server refresh (another editor saved 10) must not become the baseline of a draft that still holds 8.
  it('sends the hours / shift it LOADED when it re-renders with newer props before saving', async () => {
    const { rerender } = render(<StaffSoundoffEditForm {...base} />)
    rerender(<StaffSoundoffEditForm {...base} initialHours={10} initialShift="DS" />)
    fireEvent.click(save())
    await waitFor(() => expect(editGuardSoundoffWithReason).toHaveBeenCalledTimes(1))
    expect(editGuardSoundoffWithReason.mock.calls[0][0]).toMatchObject({ expected: { shift: 'NS', hours: 8 } })
  })
})
