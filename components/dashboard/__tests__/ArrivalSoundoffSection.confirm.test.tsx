import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const toggle = vi.fn()
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/arrival-soundoff-action', () => ({
  toggleArrivalSoundoffEnrollment: (...a: unknown[]) => toggle(...a),
  saveArrivalSoundoffWindows: vi.fn(),
}))

import { ArrivalSoundoffSection } from '../ArrivalSoundoffSection'

const ENABLE_TITLE = 'Enable Arrival Sound-off for this detachment?'
const ENABLE_DESC =
  'New Assignment Orders will get an arrival obligation, and overdue arrivals will alert the supervisor(s) immediately, then the deployment officers, then the deployment manager.'
const DISABLE_TITLE = 'Disable Arrival Sound-off?'
const ENABLE_MAYBE = 'Enable failed — check your connection and try again. It may already be enabled.'
const DISABLE_MAYBE = 'Disable failed — check your connection and try again. It may already be disabled.'
const DISABLE_DESC = 'New Assignment Orders will stop generating arrival obligations for this detachment.'

// `hidden: true` — while the alertdialog is open Radix aria-hides everything behind it.
const sw = () => screen.getByRole('switch', { hidden: true })
const ui = (initial: boolean) => (
  <ArrivalSoundoffSection
    detachmentId="det-1"
    initial={initial}
    globallyEnabled
    initialGrace={null}
    initialReminder={null}
    defaultGrace={15}
    defaultReminder={5}
    initialTier1={null}
    initialTier2={null}
    defaultTier1={30}
    defaultTier2={60}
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

describe('ArrivalSoundoffSection toggle confirmation', () => {
  it('turning it on opens an in-app alertdialog with the enable copy, never window.confirm, and does nothing yet', async () => {
    openFor(false)
    const d = await dialog()
    expect(d).toHaveTextContent(ENABLE_TITLE)
    expect(d).toHaveTextContent(ENABLE_DESC)
    expect(await dialogBtn('Enable')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(toggle).not.toHaveBeenCalled()
    expect(sw()).toHaveAttribute('aria-checked', 'false')
  })

  it('turning it off opens the disable copy, never window.confirm, and does nothing yet', async () => {
    openFor(true)
    const d = await dialog()
    expect(d).toHaveTextContent(DISABLE_TITLE)
    expect(d).toHaveTextContent(DISABLE_DESC)
    expect(await dialogBtn('Disable')).toBeInTheDocument()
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
    fireEvent.click(await dialogBtn('Enable'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Arrival Sound-off enabled'))
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith('det-1', true)
    expect(sw()).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText(/^Enabled — guards given a new Assignment Order/)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('Confirm on disable calls the action once with false, flips the switch and toasts', async () => {
    openFor(true)
    fireEvent.click(await dialogBtn('Disable'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Arrival Sound-off disabled'))
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith('det-1', false)
    expect(sw()).toHaveAttribute('aria-checked', 'false')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: copy unchanged, buttons disabled, switch locked, no second call', async () => {
    const slow = deferred<unknown>()
    toggle.mockReturnValue(slow.promise)
    openFor(false)
    fireEvent.click(await dialogBtn('Enable'))
    const pending = await dialogBtn('Enabling…')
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
    fireEvent.click(await dialogBtn('Enable'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed'))
    expect(screen.getByText('Not allowed')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(sw()).toHaveAttribute('aria-checked', 'false')
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(sw)
    await clickWhenEnabled(confirmBtn('Enable'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Arrival Sound-off enabled'))
    expect(toggle).toHaveBeenCalledTimes(2)
    expect(sw()).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Not allowed')).toBeNull()
  })

  it('a rejected call shows the fixed sentence (never the thrown text), reverts the switch, closes, and a retry works', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openFor(true)
    fireEvent.click(await dialogBtn('Disable'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DISABLE_MAYBE))
    expect(screen.getByText(DISABLE_MAYBE)).toBeInTheDocument()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'arrival-soundoff:toggle')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(sw()).toHaveAttribute('aria-checked', 'true')
    await clickWhenEnabled(sw)
    await clickWhenEnabled(confirmBtn('Disable'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Arrival Sound-off disabled'))
    expect(toggle).toHaveBeenCalledTimes(2)
    expect(sw()).toHaveAttribute('aria-checked', 'false')
  })

  it('a rejected call with the server unreachable: fixed sentence stays, connection toast shown, NO refresh, switch reverted', async () => {
    ping.setReachable(false)
    toggle.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openFor(true)
    fireEvent.click(await dialogBtn('Disable'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DISABLE_MAYBE))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(2) // the fixed sentence + the connection-lost toast
    expect(screen.getByText(DISABLE_MAYBE)).toBeInTheDocument()
    expect(sw()).toHaveAttribute('aria-checked', 'true')
  })

  it('a returned { error } after an unreachable rejection repaints once (the refresh was owed)', async () => {
    ping.setReachable(false)
    toggle.mockRejectedValueOnce(new Error('Failed to fetch'))
    openFor(true)
    fireEvent.click(await dialogBtn('Disable'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DISABLE_MAYBE))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    toggle.mockResolvedValueOnce({ error: 'Not allowed' })
    await clickWhenEnabled(sw)
    await clickWhenEnabled(confirmBtn('Disable'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    toggle.mockRejectedValueOnce(new Error(''))
    openFor(false)
    fireEvent.click(await dialogBtn('Enable'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ENABLE_MAYBE))
  })

  it('a NEXT_REDIRECT rejection shows no error and closes the dialog', async () => {
    toggle.mockRejectedValueOnce(nextRedirect())
    openFor(false)
    fireEvent.click(await dialogBtn('Enable'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/failed/)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned { error } refusal does not refresh (nothing landed)', async () => {
    toggle.mockResolvedValueOnce({ error: 'Not allowed' })
    openFor(false)
    fireEvent.click(await dialogBtn('Enable'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed'))
    expect(refresh).not.toHaveBeenCalled()
  })
})

// Displayed-state recovery after a REJECTED toggle. The switch is local state seeded once from `initial`; the
// rejection reverts it to the last confirmed value and refreshes once, and a committed write arrives as a new
// `initial`. The requested value is never shown as confirmed.
describe('ArrivalSoundoffSection rejected toggle — displayed state', () => {
  it('(1) committed but the response was lost: the refreshed `initial` shows the NEW state', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to fetch'))
    const { rerender } = mount(false)
    fireEvent.click(sw())
    fireEvent.click(await dialogBtn('Enable'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'false')) // reverted until the read lands
    rerender(ui(true)) // the refresh landed and the server says it IS enabled
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByText(/^Enabled — guards given a new Assignment Order/)).toBeInTheDocument()
    // the server has answered, so the "may already be" line is settled and goes away
    expect(screen.queryByText(ENABLE_MAYBE)).toBeNull()
  })

  it('(2) NOT committed: `initial` is unchanged after the refresh, so the OLD state stays', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to fetch'))
    const { rerender } = mount(false)
    fireEvent.click(sw())
    fireEvent.click(await dialogBtn('Enable'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(ui(false)) // fresh props arrive, still disabled
    await waitFor(() => expect(sw()).toHaveAttribute('aria-checked', 'false'))
    expect(screen.getByText(/^Disabled — no arrival obligations/)).toBeInTheDocument()
    expect(screen.getByText(ENABLE_MAYBE)).toBeInTheDocument() // nothing new was adopted, the sentence stays
  })

  it('(3) the re-read never lands: the last confirmed value stays with the "may already be" sentence', async () => {
    toggle.mockRejectedValueOnce(new Error('Failed to fetch'))
    mount(true)
    fireEvent.click(sw())
    fireEvent.click(await dialogBtn('Disable'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(sw()).toHaveAttribute('aria-checked', 'true') // last confirmed value, NOT the requested 'off'
    expect(screen.getByText(DISABLE_MAYBE)).toBeInTheDocument()
    expect(screen.getByText(/^Enabled — guards given a new Assignment Order/)).toBeInTheDocument()
  })
})
