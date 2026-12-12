// The DAR-owned-hours start / change / stop control inside DarEnrollmentSection (Decision 1,
// labels per Decision 13/23). Labels follow EFFECTIVE ownership: `ownedToday` is an SQL fact
// passed in, never inferred from the date column.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const setOwns = vi.fn()
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/dar-enrollment-action', () => ({
  toggleDarEnrollment: vi.fn(),
  setDarEnrolledAt: vi.fn(),
  setDarOwnsHoursFrom: (...a: unknown[]) => setOwns(...a),
}))

import { DarEnrollmentSection } from '../DarEnrollmentSection'

const TODAY = '2026-10-08'
type Over = Partial<{
  initial: boolean; ownsHoursFrom: string | null; ownedToday: boolean
  ownsHistory: Array<{ id: number; from: string; until: string }>
}>
const mount = (o: Over = {}) =>
  render(
    <DarEnrollmentSection
      detachmentId="det-1"
      initial={o.initial ?? true}
      enabledAt="2026-09-01T00:00:00Z"
      ownsHoursFrom={o.ownsHoursFrom ?? null}
      ownedToday={o.ownedToday ?? false}
      ownsHistory={o.ownsHistory ?? []}
      today={TODAY}
    />,
  )
const dateInput = () => screen.getByLabelText('DAR hours start date') as HTMLInputElement
const btn = (name: string) => screen.getByRole('button', { name })
const noBtn = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull()

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing(); setOwns.mockResolvedValue({ ok: true }) })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DarEnrollmentSection — DAR-owned hours', () => {
  it('1. DAR on, no start date: "Not yet" + Set start date (min = today); Save sends the picked date', async () => {
    mount()
    expect(screen.getByText('Not yet — hours still come from sound-offs')).toBeInTheDocument()
    fireEvent.click(btn('Set start date'))
    expect(dateInput().min).toBe(TODAY)
    fireEvent.change(dateInput(), { target: { value: '2026-10-09' } })
    fireEvent.click(btn('Save start date'))
    await waitFor(() => expect(setOwns).toHaveBeenCalledWith('det-1', '2026-10-09'))
    expect(setOwns).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DAR start date saved'))
  })

  it('1b. a date before min is refused client-side and never sent', () => {
    mount()
    fireEvent.click(btn('Set start date'))
    fireEvent.change(dateInput(), { target: { value: '2026-10-07' } })
    fireEvent.click(btn('Save start date'))
    expect(setOwns).not.toHaveBeenCalled()
    expect(screen.getByText('Pick today or a later date.')).toBeInTheDocument()
  })

  it('2. a future start: "Starts Oct 9, 2026" + Change + Cancel start; Cancel sends null with no dialog', async () => {
    mount({ ownsHoursFrom: '2026-10-09' })
    expect(screen.getByText('Starts Oct 9, 2026')).toBeInTheDocument()
    expect(btn('Change')).toBeInTheDocument()
    noBtn('Stop')
    fireEvent.click(btn('Cancel start'))
    await waitFor(() => expect(setOwns).toHaveBeenCalledWith('det-1', null))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('2b. Change opens the editor on the current date with min = today', () => {
    mount({ ownsHoursFrom: '2026-10-12' })
    fireEvent.click(btn('Change'))
    expect(dateInput().value).toBe('2026-10-12')
    expect(dateInput().min).toBe(TODAY)
  })

  it('3. a start in effect: "Since Oct 1, 2026" + Stop only; Stop confirms with the tomorrow copy, then sends null', async () => {
    mount({ ownsHoursFrom: '2026-10-01', ownedToday: true })
    expect(screen.getByText('Since Oct 1, 2026')).toBeInTheDocument()
    noBtn('Change'); noBtn('Set start date'); noBtn('Cancel start')
    fireEvent.click(btn('Stop'))
    const d = await dialog()
    expect(d).toHaveTextContent('From tomorrow, sound-offs fill payroll hours here again. Days up to today keep their DAR hours.')
    expect(setOwns).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Stop'))
    await waitFor(() => expect(setOwns).toHaveBeenCalledWith('det-1', null))
    expect(setOwns).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('3b. just stopped (column NULL, today still owned): says so, NOT "Not yet"; Set start date has min = tomorrow', () => {
    mount({ ownsHoursFrom: null, ownedToday: true })
    expect(screen.getByText("Stopped — DAR keeps today's hours; sound-offs fill them again from Oct 9, 2026")).toBeInTheDocument()
    expect(screen.queryByText('Not yet — hours still come from sound-offs')).toBeNull()
    fireEvent.click(btn('Set start date'))
    expect(dateInput().min).toBe('2026-10-09')
    expect(dateInput().value).toBe('2026-10-09')
  })

  it('3c. stopped today with a restart set: restart wording + Change + Cancel start; the gap clause only past tomorrow', () => {
    const { unmount } = mount({ ownsHoursFrom: '2026-10-12', ownedToday: true })
    expect(screen.getByText("Stopped — DAR keeps today's hours; DAR restarts Oct 12, 2026 (sound-offs fill the days before)")).toBeInTheDocument()
    expect(screen.queryByText(/^Starts /)).toBeNull()
    expect(btn('Change')).toBeInTheDocument()
    expect(btn('Cancel start')).toBeInTheDocument()
    fireEvent.click(btn('Change'))
    expect(dateInput().min).toBe('2026-10-09')
    unmount()

    mount({ ownsHoursFrom: '2026-10-09', ownedToday: true })
    expect(screen.getByText("Stopped — DAR keeps today's hours; DAR restarts Oct 9, 2026")).toBeInTheDocument()
    expect(screen.queryByText(/sound-offs fill the days before/)).toBeNull()
  })

  it('2c. ownership read failed (ownedToday=false) but the start is in effect: still "Since", Stop offered, no Set start date', () => {
    mount({ ownsHoursFrom: '2026-10-01', ownedToday: false })
    expect(screen.getByText('Since Oct 1, 2026')).toBeInTheDocument()
    expect(btn('Stop')).toBeInTheDocument()
    noBtn('Set start date')
    expect(screen.queryByText('Not yet — hours still come from sound-offs')).toBeNull()
  })

  it('4. closed periods list as "Earlier: Sep 1 – Sep 20, 2026" (year on both ends across a year boundary)', () => {
    mount({ ownsHistory: [{ id: 1, from: '2026-09-01', until: '2026-09-20' }, { id: 2, from: '2025-12-01', until: '2026-01-05' }] })
    expect(screen.getByText('Earlier: Sep 1 – Sep 20, 2026')).toBeInTheDocument()
    expect(screen.getByText('Earlier: Dec 1, 2025 – Jan 5, 2026')).toBeInTheDocument()
  })

  it('5. DAR off: no hours row, history still shows; ownedToday adds "Today\'s hours still come from the DAR."', () => {
    const { unmount } = mount({ initial: false, ownsHistory: [{ id: 1, from: '2026-09-01', until: '2026-09-20' }] })
    expect(screen.queryByText('DAR hours')).toBeNull()
    expect(screen.queryByText('Not yet — hours still come from sound-offs')).toBeNull()
    expect(screen.getByText('Earlier: Sep 1 – Sep 20, 2026')).toBeInTheDocument()
    expect(screen.queryByText("Today's hours still come from the DAR.")).toBeNull()
    unmount()
    mount({ initial: false, ownedToday: true, ownsHistory: [{ id: 3, from: '2026-10-01', until: '2026-10-08' }] })
    expect(screen.getByText("Today's hours still come from the DAR.")).toBeInTheDocument()
    expect(screen.getByText('Earlier: Oct 1 – Oct 8, 2026')).toBeInTheDocument()
  })

  it('6. a returned { error } shows inline and as a toast and the row reverts to what the props say', async () => {
    setOwns.mockResolvedValueOnce({ error: 'Stop the current DAR hours period first.' })
    mount()
    fireEvent.click(btn('Set start date'))
    fireEvent.click(btn('Save start date'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Stop the current DAR hours period first.'))
    expect(screen.getByText('Stop the current DAR hours period first.')).toBeInTheDocument()
    expect(screen.queryByLabelText('DAR hours start date')).toBeNull()
    expect(screen.getByText('Not yet — hours still come from sound-offs')).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('6b. a failed Stop shows its error and keeps the in-effect row', async () => {
    setOwns.mockResolvedValueOnce({ error: 'Could not save the DAR hours date. Try again.' })
    mount({ ownsHoursFrom: '2026-10-01', ownedToday: true })
    fireEvent.click(btn('Stop'))
    fireEvent.click(await dialogBtn('Stop'))
    await waitFor(() => expect(screen.getByText('Could not save the DAR hours date. Try again.')).toBeInTheDocument())
    expect(screen.getByText('Since Oct 1, 2026')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('6c. a rejected call (network drop, deploy) shows a fixed sentence, never the exception text, and repaints once', async () => {
    setOwns.mockRejectedValueOnce(new Error('Failed to find Server Action "abc123"'))
    mount()
    fireEvent.click(btn('Set start date'))
    fireEvent.change(dateInput(), { target: { value: '2026-10-09' } })
    fireEvent.click(btn('Save start date'))
    const msg = 'Save failed — check your connection and try again. It may already be saved.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    expect(screen.getByText(msg)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar:owns-hours')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByText('Not yet — hours still come from sound-offs')).toBeInTheDocument()
  })

  it('6d. a rejected call with the server unreachable: fixed sentence stays, connection toast shown, NO refresh', async () => {
    ping.setReachable(false)
    setOwns.mockRejectedValueOnce(new Error('Failed to find Server Action "abc123"'))
    mount()
    fireEvent.click(btn('Set start date'))
    fireEvent.change(dateInput(), { target: { value: '2026-10-09' } })
    fireEvent.click(btn('Save start date'))
    const msg = 'Save failed — check your connection and try again. It may already be saved.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(2)
    expect(screen.getByText(msg)).toBeInTheDocument()
  })

  it('shows the help text under the row', () => {
    mount()
    expect(screen.getByText('From this date, only the DAR fills payroll hours here; sound-offs become evidence and suggestions.')).toBeInTheDocument()
  })
})
