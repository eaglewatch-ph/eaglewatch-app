import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

const submitGuardUIR = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const flushDraft = vi.hoisted(() => vi.fn())    // records whether the controls were still enabled when it ran
const draft = vi.hoisted(() => ({ restoredAt: null as number | null, discard: vi.fn() }))   // restoredAt set ⇒ the form shows the restored-draft banner
vi.mock('../../actions', () => ({ submitGuardUIR }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
// the real wrapper reaches IndexedDB; the online path is all this test needs
const offline = vi.hoisted(() => ({ on: false, item: null as null | { payload: Array<[string, string]> } }))
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({
  submitWithOfflineFallback: async (o: { online: () => Promise<void>; buildQueueItem: () => { payload: Array<[string, string]> } }) => {
    if (offline.on) { offline.item = o.buildQueueItem(); return { queued: true } }   // the offline branch: what the runner would replay
    await o.online(); return {}
  },
}))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => <select name="incident_type" aria-label="classification" defaultValue=""><option value="">-</option></select> }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => <button type="button">capture location</button> }))
vi.mock('@/components/reports/DetachmentPicker', () => ({
  default: ({ onSelectedChange }: { onSelectedChange?: (o: { id: string; name: string } | null) => void }) =>
    <input name="detachment_id" aria-label="detachment" defaultValue="d1" onChange={(e) => onSelectedChange?.({ id: e.target.value, name: e.target.value })} />,
}))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => <input type="file" aria-label="photos" /> }))
vi.mock('@/lib/forms/use-native-draft', () => ({ useNativeDraft: () => ({ restoredAt: draft.restoredAt, discard: draft.discard, clear: () => {}, flush: flushDraft }) }))
vi.mock('@/lib/forms/draft-storage', () => ({ draftKey: (...a: string[]) => a.join(':'), readDraft: () => null, writeDraft: () => true, removeDraft: () => {} }))

import GuardUirNewForm from '../GuardUirNewForm'

const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const submit = () => fireEvent.submit(document.querySelector('form')!)
const textarea = (name: string) => document.querySelector(`textarea[name="${name}"]`) as HTMLTextAreaElement
const type = (name: string, value: string) => fireEvent.change(textarea(name), { target: { value } })
const renderForm = (rovingStores?: Record<string, Array<{ id: string; code: string; name: string }>>) =>
  render(<GuardUirNewForm detachments={[]} defaultDetachmentId={null} userId="u1" rovingStores={rovingStores} />)

beforeEach(() => {
  vi.clearAllMocks()
  flushDraft.mockReset()
  draft.restoredAt = null
  isOnline.mockReturnValue(true)
  offline.on = false
  offline.item = null
  submitGuardUIR.mockResolvedValue({})
})

describe('GuardUirNewForm — the form is locked from Submit through the kinds read and the save', () => {
  // MUTATION: delete the `<fieldset disabled={busy}>` wrapper -> red (the narrative, date and classification stay editable and a later edit is silently dropped).
  it('every input is locked from Submit through the kinds read; the save carries the text typed before Submit', async () => {
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))   // not Once: the hook's mount effect also calls it
    renderForm()
    type('who_text', 'ako po'); type('what_text', 'nakita ko ang guard na natutulog')
    expect(textarea('what_text')).not.toBeDisabled()
    submit(); await flush()
    expect(document.querySelector('form')!.className).not.toContain('hidden')      // the checking step is not up yet: only the lock protects the text
    expect(textarea('what_text')).toBeDisabled()
    expect(textarea('actions_taken')).toBeDisabled()
    expect(document.querySelector('#incident_date_day')).toBeDisabled()
    expect(screen.getByLabelText('classification')).toBeDisabled()
    expect(document.querySelector('input[name="agency_notified"]')).toBeDisabled()
    expect(submitGuardUIR).not.toHaveBeenCalled()
    await act(async () => { resolveKinds(new Set()) })                              // Off ⇒ straight to the save
    await waitFor(() => expect(submitGuardUIR).toHaveBeenCalledTimes(1))
    const fd = submitGuardUIR.mock.calls[0][1] as FormData
    expect(fd.get('what_text')).toBe('nakita ko ang guard na natutulog')
    expect(fd.get('who_text')).toBe('ako po')
    await waitFor(() => expect(textarea('what_text')).not.toBeDisabled())          // a finished (here: non-redirecting) save unlocks the form
  })

  // MUTATION: drop the `flushDraft()` call in handleSubmit -> red (never called); a call placed after `setBusy(true)` does not go red here, because the lock only lands on the next render.
  it('flushes the pending draft edit while the controls are still enabled', async () => {
    const enabledWhenFlushed: boolean[] = []
    flushDraft.mockImplementation(() => { enabledWhenFlushed.push(!textarea('what_text').disabled) })
    fetchFilingKinds.mockResolvedValue(new Set())
    renderForm()
    type('who_text', 'ako po'); type('what_text', 'nakita ko ang guard')
    submit(); await flush()
    expect(flushDraft).toHaveBeenCalledTimes(1)
    expect(flushDraft).toHaveBeenCalledWith(true)                              // #776: at Submit, another tab's draft is left alone
    expect(enabledWhenFlushed).toEqual([true])
    await waitFor(() => expect(submitGuardUIR).toHaveBeenCalledTimes(1))
  })

  // MUTATION: drop `!busy` from the RestoredDraftBanner condition -> red (Discard sits outside the locked fieldset, so it stays tappable during the kinds read and would wipe the draft mid-save).
  it('a restored draft cannot be discarded from Submit through the kinds read', async () => {
    draft.restoredAt = Date.now() - 60_000
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))
    renderForm()
    type('who_text', 'ako po'); type('what_text', 'nakita ko ang guard na natutulog')
    expect(screen.getByRole('button', { name: 'Discard restored draft' })).toBeInTheDocument()
    submit(); await flush()
    expect(document.querySelector('form')!.className).not.toContain('hidden')      // the checking step is not up yet
    expect(screen.queryByRole('button', { name: 'Discard restored draft' })).toBeNull()
    await act(async () => { resolveKinds(new Set()) })
    await waitFor(() => expect(submitGuardUIR).toHaveBeenCalledTimes(1))
    expect((submitGuardUIR.mock.calls[0][1] as FormData).get('what_text')).toBe('nakita ko ang guard na natutulog')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discard restored draft' })).toBeInTheDocument())   // a finished (non-redirecting) save brings it back
    expect(draft.discard).not.toHaveBeenCalled()
  })
})

describe('GuardUirNewForm — a rate-limited submit', () => {
  // MUTATION: revert the online callback to `setError(r.error)` -> red (the guard would read the raw code 'rate_limit_exceeded', #2201).
  it('shows the readable rate-limit message, not the raw rate_limit_exceeded code', async () => {
    fetchFilingKinds.mockResolvedValue(new Set())
    submitGuardUIR.mockResolvedValue({ error: 'rate_limit_exceeded', message: 'You have filed too many reports. Try again in 20 minutes.', retryAfter: 1200 })
    renderForm()
    type('what_text', 'nakita ko ang guard')
    submit(); await flush()
    expect(await screen.findByText('You have filed too many reports. Try again in 20 minutes.')).toBeInTheDocument()
    expect(screen.queryByText('rate_limit_exceeded')).toBeNull()
  })
})

describe('GuardUirNewForm — filed_at is stamped at the Submit tap', () => {
  it('sends the tap time even when the save happens later (the wording review delays it)', async () => {
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 13, 1, 0, 0))
    renderForm()
    type('what_text', 'nakita ko ang guard')
    submit(); await flush()
    now.mockReturnValue(Date.UTC(2026, 10, 13, 1, 30, 0))                         // the review step takes a while
    await act(async () => { resolveKinds(new Set()) })
    await waitFor(() => expect(submitGuardUIR).toHaveBeenCalledTimes(1))
    expect((submitGuardUIR.mock.calls[0][1] as FormData).get('filed_at')).toBe('2026-11-13T01:00:00.000Z')
    now.mockRestore()
  })
})

describe('GuardUirNewForm — roving post store picker', () => {
  const stores = {
    'post-r': [{ id: 'm-a', code: '0100', name: 'Alpha' }, { id: 'm-b', code: '0200', name: 'Beta' }],
    'post-s': [{ id: 'm-c', code: '0300', name: 'Gamma' }],
  }
  const pickPost = (id: string) => fireEvent.change(screen.getByLabelText('detachment'), { target: { value: id } })
  const picker = () => screen.queryByLabelText(/Which store/) as HTMLSelectElement | null

  it('a roving post shows a required store picker; a non-roving post shows none', () => {
    // failure caught: a roving report filed with no store (held for the SA), or a picker pestering guards of ordinary posts
    renderForm(stores)
    expect(picker()).toBeNull()
    pickPost('post-r')
    expect(picker()).not.toBeNull()
    expect(picker()!.required).toBe(true)
    expect(picker()!.name).toBe('mcdo_store_id')
    expect(picker()!.value).toBe('')                                                  // the placeholder, never a silent first store
    expect([...picker()!.options].map((o) => o.textContent)).toEqual(['Choose the store…', '0100 · Alpha', '0200 · Beta'])
    pickPost('post-plain')
    expect(picker()).toBeNull()
  })

  it('switching post clears the store choice', () => {
    // failure caught: post B filed with post A's store (then dropped by the database as off-list, but the guard thought it was set)
    renderForm(stores)
    pickPost('post-r')
    fireEvent.change(picker()!, { target: { value: 'm-b' } })
    expect(picker()!.value).toBe('m-b')
    pickPost('post-s')
    expect(picker()!.value).toBe('')
    expect([...picker()!.options].map((o) => o.value)).toEqual(['', 'm-c'])
  })

  it('the queued offline item carries mcdo_store_id', async () => {
    // failure caught: offline replay losing the pick, so the report lands as "store not picked" (or filed without the store the guard chose)
    offline.on = true
    isOnline.mockReturnValue(false)
    fetchFilingKinds.mockResolvedValue(new Set())
    renderForm(stores)
    pickPost('post-r')
    fireEvent.change(picker()!, { target: { value: 'm-b' } })
    type('what_text', 'nakita ko ang guard')
    submit(); await flush()
    await waitFor(() => expect(offline.item).not.toBeNull())
    expect(offline.item!.payload).toContainEqual(['mcdo_store_id', 'm-b'])
    expect(offline.item!.payload).toContainEqual(['detachment_id', 'post-r'])
  })
})

describe('GuardUirNewForm — a date about a day before the Submit tap is questioned (#395)', () => {
  // The tap is 2026-11-11 02:05 Manila; a night-shift guard types the date the shift started (the 10th).
  const TAP = Date.UTC(2026, 10, 10, 18, 5)
  let now: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    now = vi.spyOn(Date, 'now').mockReturnValue(TAP)
    fetchFilingKinds.mockResolvedValue(new Set())
  })
  afterEach(() => now.mockRestore())

  const day = () => document.querySelector('#incident_date_day') as HTMLInputElement
  const setWhen = (d: string, t: string) => {
    fireEvent.change(day(), { target: { value: d } })
    fireEvent.change(document.querySelector('input[type="time"]')!, { target: { value: t } })
  }
  const sent = (call = 0) => (submitGuardUIR.mock.calls[call][1] as FormData).get('incident_date')
  const question = () => screen.queryByRole('group', { name: 'Is the date right?' })
  const correctButton = () => screen.getByRole('button', { name: /^It happened today: / })
  const keepButton = () => screen.getByRole('button', { name: /^Keep / })

  it('"It happened today" saves the next day, and a failed save shows the corrected date', async () => {
    // failure caught: the wrong day is saved anyway, or the form still shows the old date after an error
    submitGuardUIR.mockResolvedValue({ error: 'Could not save.' })
    renderForm()
    setWhen('2026-11-10', '02:00')
    submit(); await flush()
    expect(question()).not.toBeNull()
    expect(document.querySelector('form')!.className).toContain('hidden')
    expect(submitGuardUIR).not.toHaveBeenCalled()
    fireEvent.click(correctButton())
    await waitFor(() => expect(submitGuardUIR).toHaveBeenCalledTimes(1))
    expect(sent()).toBe('2026-11-11T02:00')
    await waitFor(() => expect(screen.getByText('Could not save.')).toBeInTheDocument())
    expect(day().value).toBe('2026-11-11')
    expect(question()).toBeNull()
  })

  it('"Keep" saves the typed date; the retry does not ask again, a changed value does', async () => {
    // failure caught: a guard who is right being nagged on every retry, or a later wrong value slipping through unasked
    submitGuardUIR.mockResolvedValue({ error: 'Could not save.' })
    renderForm()
    setWhen('2026-11-10', '02:00')
    submit(); await flush()
    fireEvent.click(keepButton())
    await waitFor(() => expect(submitGuardUIR).toHaveBeenCalledTimes(1))
    expect(sent()).toBe('2026-11-10T02:00')
    await waitFor(() => expect(day()).not.toBeDisabled())
    submit(); await flush()
    expect(question()).toBeNull()
    await waitFor(() => expect(submitGuardUIR).toHaveBeenCalledTimes(2))
    expect(sent(1)).toBe('2026-11-10T02:00')
    await waitFor(() => expect(day()).not.toBeDisabled())
    setWhen('2026-11-10', '01:30')
    submit(); await flush()
    expect(question()).not.toBeNull()
    expect(submitGuardUIR).toHaveBeenCalledTimes(2)
  })

  it('"Back to the form" sends nothing and unlocks the form', async () => {
    // failure caught: a dead end (form stuck hidden or locked), or a report sent that the guard wanted to fix
    renderForm()
    setWhen('2026-11-10', '02:00')
    submit(); await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Back to the form' }))
    await flush()
    expect(question()).toBeNull()
    expect(document.querySelector('form')!.className).not.toContain('hidden')
    expect(day()).not.toBeDisabled()
    expect(day().value).toBe('2026-11-10')
    expect(screen.getByRole('button', { name: 'Submit UIR' })).not.toBeDisabled()
    expect(submitGuardUIR).not.toHaveBeenCalled()
  })

  it('an incident a few hours old is sent with no question', async () => {
    // failure caught: every ordinary report gaining an extra step
    renderForm()
    setWhen('2026-11-10', '23:00')
    submit(); await flush()
    expect(question()).toBeNull()
    await waitFor(() => expect(submitGuardUIR).toHaveBeenCalledTimes(1))
    expect(sent()).toBe('2026-11-10T23:00')
  })

  it('offline: the queued item carries the corrected date', async () => {
    // failure caught: the replay (which never asks) sending the wrong day
    offline.on = true
    isOnline.mockReturnValue(false)
    renderForm()
    setWhen('2026-11-10', '02:00')
    submit(); await flush()
    fireEvent.click(correctButton())
    await waitFor(() => expect(offline.item).not.toBeNull())
    expect(offline.item!.payload).toContainEqual(['incident_date', '2026-11-11T02:00'])
    expect(offline.item!.payload.filter(([k]) => k === 'incident_date')).toHaveLength(1)
  })

  it('does not say "today" when the corrected date is the day before the filing', async () => {
    // failure caught: a late-evening time filed after midnight offered as "today" although the date shown is yesterday
    now.mockReturnValue(Date.UTC(2026, 10, 10, 16, 30))   // 2026-11-11 00:30 Manila
    renderForm()
    setWhen('2026-11-09', '23:30')
    submit(); await flush()
    expect(screen.queryByRole('button', { name: /today/i })).toBeNull()
    expect(screen.getByRole('button', { name: /^Change to Nov 10, 2026/ })).toBeInTheDocument()
  })
})
