// app/dashboard/settings/__tests__/DisplaySection.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const save = vi.hoisted(() => vi.fn(async (_ownerId: string, _input: unknown) => ({ ok: true })))
vi.mock('../actions', () => ({ saveDisplayPrefs: save }))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
const toastError = vi.hoisted(() => vi.fn())
const toastDismiss = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError, dismiss: toastDismiss } }))

import DisplaySection from '../DisplaySection'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { RefreshGate, holdRefresh } from './refreshGate'
import { SAVED_THEN_RELOADED_TEXT } from '../saveNotes'

// The recovery refresh probes /api/public/ping first (lib/ui/safe-refresh.ts): by default the server answers.
const fetchMock = vi.fn()
beforeEach(() => { fetchMock.mockResolvedValue({ ok: true, status: 204 }); vi.stubGlobal('fetch', fetchMock) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); save.mockClear(); refresh.mockClear(); fetchMock.mockReset(); toastError.mockClear(); toastDismiss.mockClear() })

const OPTIONS = [
  { value: '/dashboard/notifications', label: 'Notifications (Inbox)' },
  { value: '/dashboard/admin/manhour', label: 'Manhour' },
]

const ui = (over: Partial<React.ComponentProps<typeof DisplaySection>> = {}) => (
  <DisplaySection ownerId="u1" initialLandingPath={null} initialDensity="comfortable" landingOptions={[]} {...over} />
)

/** Save and every input of the form are disabled (the Sidebar block has its own controls and is not part of this form). */
const controlsDisabled = () => {
  const off = [screen.getByRole('combobox'), screen.getByRole('button', { name: 'Compact' }), screen.getByRole('button', { name: 'Comfortable' }), screen.getByRole('button', { name: /^(Save display settings|Saving…|Checking…)$/ })]
    .map((el) => (el as HTMLButtonElement).disabled)
  return off.every(Boolean) ? true : off.some(Boolean) ? (() => { throw new Error('controls disagree: ' + off.join()) })() : false
}

/** The controls are locked while a save is in flight: wait for it to settle before the next interaction. */
const settled = () => waitFor(() => expect((screen.getByRole('button', { name: 'Save display settings' }) as HTMLButtonElement).disabled).toBe(false))

const clickSave = () => fireEvent.click(screen.getByRole('button', { name: 'Save display settings' }))

describe('DisplaySection', () => {
  it('has no Theme control and no Keyboard section any more', () => {
    render(ui())
    expect(screen.queryByText('Theme')).toBeNull()
    expect(screen.queryByRole('option', { name: 'Match system' })).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('changing only the density sends only the density (the stored landing page and theme are not sent)', async () => {
    render(ui({ initialLandingPath: '/dashboard/admin/manhour', landingOptions: OPTIONS }))
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledWith('u1', { tableDensity: 'compact' })
  })

  it('changing only the landing page sends only the landing page; choosing the role home sends null', async () => {
    render(ui({ initialLandingPath: '/dashboard/admin/manhour', landingOptions: OPTIONS }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } })
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledWith('u1', { defaultLandingPath: null })
  })

  it('an untouched form sends nothing', async () => {
    render(ui({ initialLandingPath: '/dashboard/admin/manhour', landingOptions: OPTIONS }))
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledWith('u1', {})
  })

  it('after a good save the baseline moves: the next save sends only what changed since', async () => {
    render(ui({ landingOptions: OPTIONS }))
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(screen.getByText('Saved.')).toBeTruthy())
    await settled()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '/dashboard/notifications' } })
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenLastCalledWith('u1', { defaultLandingPath: '/dashboard/notifications' })
  })

  it('a refused save keeps the baseline, so the change is sent again on retry', async () => {
    save.mockResolvedValueOnce({ ok: false, error: 'Could not save — check your connection and try again.' } as never)
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(screen.getByText(/Could not save/)).toBeTruthy())
    await screen.findByRole('button', { name: 'Save display settings' }) // the transition has settled (the label reads "Checking…" until then)
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenLastCalledWith('u1', { tableDensity: 'compact' })
  })

  it('a rejected save shows the fixed retry text, adds the breadcrumb and refreshes once', async () => {
    save.mockRejectedValueOnce(new Error('boom'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy())
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'settings:display:save')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastError).not.toHaveBeenCalled()
  })

  it('a rejected save while the server is unreachable keeps the edits, does not refresh (no hard reload), shows the connection-lost toast and unlocks the form', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    save.mockRejectedValueOnce(new Error('boom'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0][0]).toBe(UNSAVED_EDITS_TOAST_TEXT)
    expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
    await settled()
    expect(controlsDisabled()).toBe(false)
    expect(screen.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true') // the edit is still shown
  })

  it('unreachable rejection -> toast, then a successful re-Save dismisses the toast and drops the online retry', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    save.mockRejectedValueOnce(new Error('boom'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    await settled()
    toastDismiss.mockClear()
    clickSave()
    await waitFor(() => expect(screen.getByText(SAVED_THEN_RELOADED_TEXT)).toBeTruthy()) // a refresh was owed: not a plain "Saved." (#1966)
    expect(screen.queryByText('Saved.')).toBeNull()
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    window.dispatchEvent(new Event('online'))
    await new Promise((r) => setTimeout(r, 0))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a re-Save that comes back with a returned error runs the owed recovery refresh once and dismisses the toast (the server answered)', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    save.mockRejectedValueOnce(new Error('boom'))
    save.mockResolvedValueOnce({ ok: false, error: 'Not allowed' } as never)
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    await settled()
    toastDismiss.mockClear()
    fetchMock.mockResolvedValue({ ok: true, status: 204 }) // the server is back: it just answered
    clickSave()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    expect(screen.getByText('Not allowed')).toBeTruthy()
    expect(toastError).toHaveBeenCalledTimes(1) // no second toast
    window.dispatchEvent(new Event('online'))
    await new Promise((r) => setTimeout(r, 0))
    expect(refresh).toHaveBeenCalledTimes(1) // the online retry was dropped, not left to double-refresh
  })

  it('owed refresh + a Save that sends nothing (the edit reverted to the stale baseline): the toast and retry go, no extra refresh (the action revalidates the page)', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    save.mockRejectedValueOnce(new Error('boom'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    await settled()
    fireEvent.click(screen.getByRole('button', { name: 'Comfortable' })) // back to the stale baseline: nothing to send
    toastDismiss.mockClear()
    clickSave()
    await waitFor(() => expect(screen.getByText(SAVED_THEN_RELOADED_TEXT)).toBeTruthy()) // not a plain "Saved." (#1966)
    expect(save).toHaveBeenLastCalledWith('u1', {})
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('nothing owed + a returned error: no extra refresh', async () => {
    save.mockResolvedValueOnce({ ok: false, error: 'Not allowed' } as never)
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(screen.getByText('Not allowed')).toBeTruthy())
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled() // not even a probe
  })

  it('a rejected save while the browser is offline keeps the edits and shows no toast (the offline bar owns it)', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    save.mockRejectedValueOnce(new Error('boom'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy())
    await settled()
    expect(toastError).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('after an offline rejection a re-Save sends the same edit again, and only the edited field', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    save.mockRejectedValueOnce(new Error('boom'))
    render(ui({ initialLandingPath: '/dashboard/admin/manhour', landingOptions: OPTIONS }))
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy())
    await settled()
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenLastCalledWith('u1', { tableDensity: 'compact' })
  })

  it('#1966: a lost-but-committed save, then a revert to the stale baseline and Save: the form flips to the server value and says so, never a plain "Saved."', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    save.mockRejectedValueOnce(new Error('boom')) // the response is lost, but the server committed Compact
    const { rerender } = render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1)) // refresh owed
    await settled()
    fireEvent.click(screen.getByRole('button', { name: 'Comfortable' })) // equal to the stale baseline
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    clickSave()
    await waitFor(() => expect(screen.getByText(SAVED_THEN_RELOADED_TEXT)).toBeTruthy())
    expect(save).toHaveBeenLastCalledWith('u1', {}) // the revert sent nothing
    expect(screen.queryByText('Saved.')).toBeNull()
    // the ok result revalidated: fresh props now hold what the server committed
    rerender(ui({ initialDensity: 'compact' }))
    expect(screen.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(SAVED_THEN_RELOADED_TEXT)).toBeTruthy()
  })

  it('a plain ok save with nothing owed still says "Saved."', async () => {
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(screen.getByText('Saved.')).toBeTruthy())
    expect(screen.queryByText(SAVED_THEN_RELOADED_TEXT)).toBeNull()
  })

  it('a rejected save when the ping fails (browser says online) behaves like offline: no refresh, toast, edits kept', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    save.mockRejectedValueOnce(new Error('boom'))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
    await settled()
    expect(screen.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true')
  })
})

describe('DisplaySection when the stored choices could not be read', () => {
  it('shows an alert with a Reload button instead of the form and the Save button', () => {
    render(ui({ displayLoadFailed: true, landingOptions: OPTIONS }))
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load your display settings.")
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Compact' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save display settings' })).toBeNull()
  })

  it('Reload refreshes the route', async () => {
    render(ui({ displayLoadFailed: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Reload while the server is unreachable does not refresh (no hard reload) and says so, with the neutral text', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    render(ui({ displayLoadFailed: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0][0]).toBe(OFFLINE_TOAST_TEXT)
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Reload' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('after a refresh turns the failed read into a good one, shows the stored values and does not send the failed-read defaults', async () => {
    const { rerender } = render(ui({ displayLoadFailed: true, landingOptions: OPTIONS }))
    rerender(ui({ displayLoadFailed: false, initialLandingPath: '/dashboard/admin/manhour', initialDensity: 'compact', landingOptions: OPTIONS }))
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('/dashboard/admin/manhour')
    expect(screen.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByRole('alert')).toBeNull()

    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledWith('u1', {}) // not the defaults (role-home landing, comfortable density)
  })

  it('a failed read AFTER the form mounted (a background focus refresh) keeps the form and the unsaved draft, with no alert', async () => {
    const { rerender } = render(ui({ initialLandingPath: '/dashboard/admin/manhour', initialDensity: 'comfortable', landingOptions: OPTIONS }))
    fireEvent.click(screen.getByRole('button', { name: 'Compact' })) // the draft
    rerender(ui({ displayLoadFailed: true, initialLandingPath: null, initialDensity: 'comfortable', landingOptions: [] }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true')
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('/dashboard/admin/manhour') // not the failed read's defaults
    // and the next good render still adopts fresh values for untouched fields
    rerender(ui({ initialLandingPath: '/dashboard/notifications', initialDensity: 'comfortable', landingOptions: OPTIONS }))
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('/dashboard/notifications')
    expect(screen.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true')
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledWith('u1', { tableDensity: 'compact' })
  })

  it('a failed read for a different owner (never good for that owner) still shows the alert', () => {
    const { rerender } = render(ui({ ownerId: 'u1' }))
    rerender(ui({ ownerId: 'u2', displayLoadFailed: true }))
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save display settings' })).toBeNull()
  })

  it('renders the form and no alert when the read worked', () => {
    render(ui())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save display settings' })).toBeTruthy()
  })
})

describe('DisplaySection adopts fresh server props (#1912)', () => {
  const lastSent = () => save.mock.calls.at(-1)![1]
  const density = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed')

  it('an untouched density adopts the new server value; an edited landing page is kept; the next save sends only the edit', async () => {
    const { rerender } = render(ui({ landingOptions: OPTIONS }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '/dashboard/admin/manhour' } })
    rerender(ui({ landingOptions: OPTIONS, initialDensity: 'compact' }))
    expect(density('Compact')).toBe('true')
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('/dashboard/admin/manhour')
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(lastSent()).toEqual({ defaultLandingPath: '/dashboard/admin/manhour' })
  })

  it('an untouched landing page adopts the new server value', () => {
    const { rerender } = render(ui({ landingOptions: OPTIONS }))
    rerender(ui({ landingOptions: OPTIONS, initialLandingPath: '/dashboard/admin/manhour' }))
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('/dashboard/admin/manhour')
  })

  it('an edited density is kept and the baseline moves to the server value (nothing to send)', async () => {
    const { rerender } = render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    rerender(ui({ initialDensity: 'compact' }))
    expect(density('Compact')).toBe('true')
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(lastSent()).toEqual({})
  })

  it('every control and Save are disabled while a save is in flight, and enabled again once it resolves', async () => {
    let resolve!: (v: { ok: boolean }) => void
    save.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    render(ui({ landingOptions: OPTIONS }))
    expect(controlsDisabled()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(controlsDisabled()).toBe(true)
    resolve({ ok: true })
    await screen.findByText('Saved.')
    await waitFor(() => expect(controlsDisabled()).toBe(false))
  })

  describe.each([
    ['props arrive before the save resolves', true],
    ['props arrive after the save resolves', false],
  ])('%s', (_name, propsFirst) => {
    it('the baseline becomes the sent values for sent fields and the latest server values for the others', async () => {
      let resolve!: (v: { ok: boolean }) => void
      save.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
      const { rerender } = render(ui({ landingOptions: OPTIONS }))
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '/dashboard/admin/manhour' } })
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
      const fresh = ui({ landingOptions: OPTIONS, initialLandingPath: '/dashboard/admin/manhour', initialDensity: 'compact' })
      // Resolve inside act: the action's continuation (baseline + status updates) runs after an await, outside any act scope, so left to the
      // scheduler its commit raced with the next step under load. Awaiting it here makes 'the save has resolved' a settled fact before the props move.
      const resolveSave = () => act(async () => { resolve({ ok: true }) })
      if (propsFirst) { rerender(fresh); await resolveSave() } else { await resolveSave(); await screen.findByText('Saved.'); rerender(fresh) }
      await screen.findByText('Saved.')
      await settled()
      expect(density('Compact')).toBe('true')
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
      expect(lastSent()).toEqual({}) // density (not sent) did not revert to the click-time comfortable baseline
      await settled()
      fireEvent.click(screen.getByRole('button', { name: 'Comfortable' }))
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(3))
      expect(lastSent()).toEqual({ tableDensity: 'comfortable' })
    })
  })

  describe('a save that is rejected (the response is lost)', () => {
    const FAILED = 'Save failed — check your connection and try again.'
    const cases = [
      {
        field: 'landing',
        edit: () => fireEvent.change(screen.getByRole('combobox'), { target: { value: '/dashboard/admin/manhour' } }),
        committed: { initialLandingPath: '/dashboard/admin/manhour' },
        shown: () => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('/dashboard/admin/manhour'),
        change: () => fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } }),
        next: { defaultLandingPath: null },
        again: { defaultLandingPath: '/dashboard/admin/manhour' },
      },
      {
        field: 'density',
        edit: () => fireEvent.click(screen.getByRole('button', { name: 'Compact' })),
        committed: { initialDensity: 'compact' as const },
        shown: () => expect(density('Compact')).toBe('true'),
        change: () => fireEvent.click(screen.getByRole('button', { name: 'Comfortable' })),
        next: { tableDensity: 'comfortable' },
        again: { tableDensity: 'compact' },
      },
    ]
    // The page: its props change inside the refresh's transition, as they do in the app.
    let setFresh!: (o: Partial<React.ComponentProps<typeof DisplaySection>>) => void
    function Fresh() {
      const [over, set] = useState<Partial<React.ComponentProps<typeof DisplaySection>>>({})
      setFresh = set
      return withGate(over)
    }
    const withGate = (over: Partial<React.ComponentProps<typeof DisplaySection>> = {}) => <>{ui({ landingOptions: OPTIONS, ...over })}<RefreshGate /></>

    it.each(cases)('$field: stays locked until the recovery refresh settles; the committed value arrives, the baseline moves and a later save sends only a new edit (#1936, R3-F1)', async ({ edit, committed, shown, change, next }) => {
      let reject!: (e: Error) => void
      save.mockImplementationOnce(() => new Promise((_r, j) => { reject = j }))
      const release = holdRefresh(refresh, () => setFresh(committed))
      render(<Fresh />)
      edit()
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
      expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled() // a normal in-flight save still reads "Saving…"
      reject(new Error('lost'))
      await screen.findByText(FAILED)
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      // The refresh is still in flight: nothing can be edited and Save cannot be clicked, so a retry cannot diff against the old baseline.
      expect(controlsDisabled()).toBe(true)
      expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled() // not "Saving…" next to the failure text
      fireEvent.click(screen.getByRole('button', { name: 'Checking…' }))
      expect(save).toHaveBeenCalledTimes(1)
      release() // the refresh settles and delivers what the server committed
      await waitFor(() => expect(controlsDisabled()).toBe(false))
      shown()
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
      expect(lastSent()).toEqual({}) // the server already has it
      await settled()
      change()
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(3))
      expect(lastSent()).toEqual(next)
    })

    it.each(cases)('$field: the server committed it and the props landed before the rejection: an external change afterwards is adopted, not overwritten (R3-B1)', async ({ edit, committed }) => {
      let reject!: (e: Error) => void
      save.mockImplementationOnce(() => new Promise((_r, j) => { reject = j }))
      const { rerender } = render(withGate())
      edit()
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
      rerender(withGate(committed)) // props first ...
      reject(new Error('lost')) // ... then the rejection and its (identical) refresh
      await screen.findByText(FAILED)
      await waitFor(() => expect(controlsDisabled()).toBe(false))
      // Another tab then sets the other value: the untouched field adopts it.
      rerender(withGate({ initialLandingPath: null, initialDensity: 'comfortable' }))
      expect(density('Comfortable')).toBe('true')
      expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('')
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
      expect(lastSent()).toEqual({})
    })

    it.each(cases)('$field: nothing committed (props unchanged): after the refresh settles the next save sends the edit again', async ({ edit, again }) => {
      let reject!: (e: Error) => void
      save.mockImplementationOnce(() => new Promise((_r, j) => { reject = j }))
      const release = holdRefresh(refresh)
      render(withGate())
      edit()
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
      reject(new Error('lost'))
      await screen.findByText(FAILED)
      expect(controlsDisabled()).toBe(true)
      release()
      await waitFor(() => expect(controlsDisabled()).toBe(false))
      clickSave()
      await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
      expect(lastSent()).toEqual(again)
    })
  })
})

describe('DisplaySection while viewing as someone else', () => {
  it('shows one notice and disables Save (nothing is sent)', () => {
    render(ui({ viewingAs: true, landingOptions: OPTIONS }))
    expect(screen.getByRole('status').textContent).toBe("You're viewing as someone else — changes here aren't saved.")
    expect((screen.getByRole('button', { name: 'Save display settings' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save display settings' }))
    expect(save).not.toHaveBeenCalled()
  })

  it('shows no notice and an enabled Save otherwise', () => {
    render(ui())
    expect(screen.queryByRole('status')).toBeNull()
    expect((screen.getByRole('button', { name: 'Save display settings' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('when the server still refuses (stale flag) the guard text shows in the error line', async () => {
    save.mockResolvedValueOnce({ ok: false, error: 'Not saved while viewing as someone else' } as never)
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    clickSave()
    await screen.findByText('Not saved while viewing as someone else')
  })
})
