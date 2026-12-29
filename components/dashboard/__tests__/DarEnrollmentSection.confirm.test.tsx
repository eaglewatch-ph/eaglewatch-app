import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

const toggle = vi.fn()
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/dar-enrollment-action', () => ({
  toggleDarEnrollment: (...a: unknown[]) => toggle(...a),
  setDarEnrolledAt: vi.fn(),
  setDarOwnsHoursFrom: vi.fn(),
}))

import { DarEnrollmentSection } from '../DarEnrollmentSection'

const ENABLE_TITLE = 'Enroll this detachment in DAR?'
const ENABLE_DESC =
  'Supervisors will be able to file DAR. Compliance metrics will start counting this detachment from today. From today, only the DAR fills payroll hours here — sound-offs become evidence and suggestions. Stopping takes effect from tomorrow, so today cannot be switched back.'
const DISABLE_TITLE = 'Un-enroll?'
const DISABLE_DESC =
  'DAR submissions for this detachment will stop counting toward compliance metrics. Days already recorded by the DAR keep their hours.'

// `hidden: true` — while the alertdialog is open Radix aria-hides everything behind it.
const sw = () => screen.getByRole('switch', { hidden: true })
const ui = (initial: boolean) => (
  <DarEnrollmentSection
    detachmentId="det-1"
    initial={initial}
    enabledAt={initial ? '2026-09-01T00:00:00Z' : null}
    ownsHoursFrom={initial ? '2026-09-01' : null}
    ownedToday={initial}
    ownsHistory={[]}
    today="2026-10-08"
  />
)
const mount = (initial: boolean) => render(ui(initial))
const openFor = (initial: boolean) => {
  mount(initial)
  fireEvent.click(sw())
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  toggle.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DarEnrollmentSection toggle confirmation', () => {
  it('turning it on opens an in-app alertdialog with the enable copy, never window.confirm, and does nothing yet', async () => {
    openFor(false)
    const d = await dialog()
    expect(d).toHaveTextContent(ENABLE_TITLE)
    expect(d).toHaveTextContent(ENABLE_DESC)
    // The payroll consequence is stated plainly: DAR-only hours from today, Stop from tomorrow.
    expect(d).toHaveTextContent(/only the DAR fills payroll hours here/)
    expect(d).toHaveTextContent(/sound-offs become evidence and suggestions/)
    expect(d).toHaveTextContent(/Stopping takes effect from tomorrow/)
    expect(await dialogBtn('Enroll')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(toggle).not.toHaveBeenCalled()
    expect(sw()).toHaveAttribute('aria-checked', 'false')
  })

  it('turning it off opens the disable copy, never window.confirm, and does nothing yet', async () => {
    openFor(true)
    const d = await dialog()
    expect(d).toHaveTextContent(DISABLE_TITLE)
    expect(d).toHaveTextContent(DISABLE_DESC)
    expect(await dialogBtn('Un-enroll')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(toggle).not.toHaveBeenCalled()
    expect(sw()).toHaveAttribute('aria-checked', 'true')
  })

  it.each([
    ['enable', false, 'false'],
    ['disable', true, 'true'],
  ])('Cancel on %s runs nothing and the switch keeps its old state', async (_n, initial, still) => {
    openFor(initial)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toggle).not.toHaveBeenCalled()
    expect(sw()).toHaveAttribute('aria-checked', still)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Escape closes the dialog without toggling', async () => {
    openFor(false)
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toggle).not.toHaveBeenCalled()
    expect(sw()).toHaveAttribute('aria-checked', 'false')
  })

  it('Confirm on enable calls the action once with true, flips the switch and toasts', async () => {
    openFor(false)
    fireEvent.click(await dialogBtn('Enroll'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Detachment enrolled in DAR'))
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith('det-1', true)
    expect(sw()).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('Active since')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('Confirm on disable calls the action once with false, flips the switch and toasts', async () => {
    openFor(true)
    fireEvent.click(await dialogBtn('Un-enroll'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Detachment un-enrolled from DAR'))
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith('det-1', false)
    expect(sw()).toHaveAttribute('aria-checked', 'false')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: copy unchanged, buttons disabled, switch locked, no second call', async () => {
    const slow = deferred<unknown>()
    toggle.mockReturnValue(slow.promise)
    openFor(false)
    fireEvent.click(await dialogBtn('Enroll'))
    const pending = await dialogBtn('Enrolling…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(toggle).toHaveBeenCalledTimes(1)
    // the optimistic flip must not rewrite the dialog's copy while it is still on screen
    expect(await dialog()).toHaveTextContent(ENABLE_TITLE)
    expect(sw()).toBeDisabled()
    await act(async () => { slow.resolve({ ok: true }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(sw()).toHaveAttribute('aria-checked', 'true')
  })

  it('a returned { error } shows inline and as a toast, reverts the switch, closes, and a retry works', async () => {
    toggle.mockResolvedValueOnce({ error: 'Not allowed' })
    openFor(false)
    fireEvent.click(await dialogBtn('Enroll'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed'))
    expect(screen.getByText('Not allowed')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(sw()).toHaveAttribute('aria-checked', 'false')
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(sw)
    await clickWhenEnabled(confirmBtn('Enroll'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Detachment enrolled in DAR'))
    expect(toggle).toHaveBeenCalledTimes(2)
    expect(sw()).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Not allowed')).toBeNull()
  })

  it('a rejected call shows the fixed sentence, reverts the switch, closes, and a retry works', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openFor(true)
    fireEvent.click(await dialogBtn('Un-enroll'))
    const msg = 'Save failed — check your connection and try again. It may already be saved.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    expect(screen.getByText(msg)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(sw()).toHaveAttribute('aria-checked', 'true')
    await clickWhenEnabled(sw)
    await clickWhenEnabled(confirmBtn('Un-enroll'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Detachment un-enrolled from DAR'))
    expect(toggle).toHaveBeenCalledTimes(2)
    expect(sw()).toHaveAttribute('aria-checked', 'false')
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    toggle.mockRejectedValueOnce(new Error(''))
    openFor(false)
    fireEvent.click(await dialogBtn('Enroll'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Save failed — check your connection and try again. It may already be saved.'))
  })

  it('a rejected call repaints from the server once the probe passes', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openFor(true)
    fireEvent.click(await dialogBtn('Un-enroll'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected call with the server unreachable: fixed sentence stays, connection toast shown, NO refresh', async () => {
    ping.setReachable(false)
    toggle.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openFor(true)
    fireEvent.click(await dialogBtn('Un-enroll'))
    const msg = 'Save failed — check your connection and try again. It may already be saved.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(2)
    expect(screen.getByText(msg)).toBeInTheDocument()
    expect(sw()).toHaveAttribute('aria-checked', 'true')
  })

  it('a NEXT_REDIRECT rejection shows no error and closes the dialog', async () => {
    toggle.mockRejectedValueOnce(nextRedirect())
    openFor(false)
    fireEvent.click(await dialogBtn('Enroll'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/Something went wrong/)).toBeNull()
  })
})

describe('DarEnrollmentSection with no active post', () => {
  const noPosts = {
    activePosts: 0, assigned: 1, canOpen: 1, coverageCanOpen: 0,
    state: 'no_posts' as const, missingDutyWindows: false, hasSubmittedProposal: false,
  }
  const REASON = 'Add at least one active post before you turn DAR on.'

  it('cannot be switched on, and says why', () => {
    render(<DarEnrollmentSection detachmentId="det-1" initial={false} enabledAt={null} ownsHoursFrom={null}
      ownedToday={false} ownsHistory={[]} today="2026-10-08" readiness={noPosts} />)
    expect(sw()).toBeDisabled()
    expect(sw()).toHaveAccessibleDescription(REASON)
  })

  it('a site already on can still be switched off', async () => {
    render(<DarEnrollmentSection detachmentId="det-1" initial enabledAt="2026-09-01T00:00:00Z" ownsHoursFrom="2026-09-01"
      ownedToday ownsHistory={[]} today="2026-10-08" readiness={noPosts} />)
    expect(screen.queryByText(REASON)).toBeNull()
    fireEvent.click(sw())
    fireEvent.click(await dialogBtn('Un-enroll'))
    await waitFor(() => expect(toggle).toHaveBeenCalledWith('det-1', false))
  })
})

// Displayed-state recovery after a REJECTED toggle. The switch is local state seeded from `initial`; the rejection
// reverts it to the last confirmed value and refreshes once, and a committed write arrives as a new `initial`.
describe('DarEnrollmentSection rejected toggle — displayed state', () => {
  const MAYBE = 'Save failed — check your connection and try again. It may already be saved.'

  it('committed but the response was lost: the refreshed `initial` flips the switch and the gated controls', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to fetch'))
    const { rerender } = mount(false)
    fireEvent.click(sw())
    fireEvent.click(await dialogBtn('Enroll'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'false')) // reverted until the read lands
    expect(screen.queryByText('Active since')).toBeNull()
    expect(screen.getByText(MAYBE)).toBeInTheDocument()
    rerender(ui(true)) // the refresh landed and the server says it IS enrolled
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByText('Active since')).toBeInTheDocument()
    expect(screen.getByText('DAR hours')).toBeInTheDocument()
    // the server has answered, so the "may already be saved" line is settled and goes away
    expect(screen.queryByText(MAYBE)).toBeNull()
  })

  it('committed un-enroll with the response lost: the refreshed `initial` hides the enrolled-only controls', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to fetch'))
    const { rerender } = mount(true)
    fireEvent.click(sw())
    fireEvent.click(await dialogBtn('Un-enroll'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'true'))
    rerender(ui(false))
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'false'))
    expect(screen.queryByText('Active since')).toBeNull()
    expect(screen.getByText(/Not enrolled/)).toBeInTheDocument()
  })

  it('NOT committed: `initial` is unchanged after the refresh, so the old state and the sentence stay', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to fetch'))
    const { rerender } = mount(false)
    fireEvent.click(sw())
    fireEvent.click(await dialogBtn('Enroll'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(ui(false)) // fresh props arrive, still not enrolled
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'false'))
    expect(screen.queryByText('Active since')).toBeNull()
    expect(screen.getByText(MAYBE)).toBeInTheDocument()
  })
})
