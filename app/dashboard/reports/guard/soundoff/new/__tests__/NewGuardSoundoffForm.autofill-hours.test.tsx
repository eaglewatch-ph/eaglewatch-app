import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { draftKey, writeDraft, readDraft } from '@/lib/forms/draft-storage'

// End of Duty auto-fills "Hours Rendered" from the open Start. The suggestion is dropped while
// offline (effectiveOpenStartTime = null), so the guard can pick End BEFORE a suggestion exists;
// once connectivity returns the suggestion appears and must fill the still-empty field — but only
// once per visit to End, never refilling after the guard clears it.
let online = false
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => online, useOnlineStatus: () => online }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({ deleteGuardSoundoff: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({
  submitWithOfflineFallback: async (opts: { online: () => Promise<void> }) => { await opts.online(); return { queued: false } },
}))
vi.mock('@/lib/offline/identity', () => ({
  getAdmittedIdentity: vi.fn().mockResolvedValue(null),
  readPrescribedMap: () => null,
}))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({
  useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }),
}))
let draftRestored: Record<string, unknown> | null = null
// `realDraft` runs the real hook (storage restore + debounced autosave) for the tests that must see what is left in storage after the autosave.
let realDraft = false
vi.mock('@/lib/forms/use-controlled-draft', async () => {
  const actual = await vi.importActual<typeof import('@/lib/forms/use-controlled-draft')>('@/lib/forms/use-controlled-draft')
  return {
    useControlledDraft: (...args: Parameters<typeof actual.useControlledDraft>) =>
      realDraft ? actual.useControlledDraft(...args) : { restored: draftRestored, restoredAt: draftRestored ? 1 : null, clear: vi.fn() },
  }
})
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/reports/DetachmentPicker', () => ({
  default: ({ name, selectedId, onChange }: { name: string; selectedId: string; onChange: (id: string) => void }) => (
    <input aria-label="Detachment" name={name} value={selectedId} onChange={(e) => onChange(e.target.value)} />
  ),
}))

import NewGuardSoundoffForm from '../NewGuardSoundoffForm'

const START = '2026-10-06T00:00:00Z'
const NOW = Date.parse('2026-10-06T04:00:00Z') // 4h after START -> suggestion "4"

const ui = (extra: { openStartId?: string | null; openStartUnreadable?: boolean; defaultDetachmentId?: string | null; detachments?: { id: string; name: string; city: null; area: null; prescribed_ds: number }[] } = {}) => (
  <NewGuardSoundoffForm
    action={vi.fn()}
    openStartTime={START}
    staleStartLabel={null}
    detachments={[]}
    defaultDetachmentId={null}
    userId="u1"
    nowMs={NOW}
    {...extra}
  />
)
const hours = (container: HTMLElement) => container.querySelector<HTMLInputElement>('input[name="hours_rendered"]')!

beforeEach(() => { online = false; draftRestored = null; realDraft = false })
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('NewGuardSoundoffForm hours auto-fill', () => {
  // Mounted online (a live render), then the signal drops and returns: a form cold-opened offline never suggests (see the pinned-Start describe below).
  it('fills the empty hours field when the suggestion appears after coming back online', () => {
    online = true
    const { container, rerender } = render(ui())
    online = false
    rerender(ui())
    fireEvent.click(screen.getByLabelText('End of Duty'))
    expect(hours(container).value).toBe('') // offline: no suggestion yet

    online = true
    rerender(ui())
    expect(hours(container).value).toBe('4')
  })

  it('keeps hours the guard typed before the late suggestion arrived', () => {
    online = true
    const { container, rerender } = render(ui())
    online = false
    rerender(ui())
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.change(hours(container), { target: { value: '6' } }) // typed while offline

    online = true
    rerender(ui())
    expect(hours(container).value).toBe('6')
  })

  it('does not refill after the guard clears an auto-filled value', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(NOW)
    online = true
    const { container } = render(ui())
    fireEvent.click(screen.getByLabelText('End of Duty'))
    expect(hours(container).value).toBe('4')

    fireEvent.change(hours(container), { target: { value: '' } })
    expect(hours(container).value).toBe('')

    // The 60s tick moves the suggestion 4 -> 5; the effect re-runs but must stay out of the way.
    vi.setSystemTime(NOW + 60 * 60_000)
    await act(async () => { vi.advanceTimersByTime(60_000) })
    expect(screen.getByText(/Auto-suggested/)).toHaveTextContent('5 hrs')
    expect(hours(container).value).toBe('')
  })

  it('refills once when the guard leaves End and comes back to it', () => {
    online = true
    const { container } = render(ui())
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.change(hours(container), { target: { value: '' } })

    fireEvent.click(screen.getByLabelText('Day-Off'))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    expect(hours(container).value).toBe('4')

    fireEvent.change(hours(container), { target: { value: '' } })
    expect(hours(container).value).toBe('') // one fill per visit, not a loop
  })
})

// An End carries the Start it was rendered against (expected_start_id). Losing it lets the queued replay (or a
// restored draft) close whichever Start is open later, with the first Start's hours and photo.
describe('NewGuardSoundoffForm End is pinned to the Start it was rendered against', () => {
  const startField = (container: HTMLElement) => container.querySelector<HTMLInputElement>('input[name="expected_start_id"]')
  const photoFiled = () => screen.getByRole('button', { name: /Submit Sound-off|Submitting/ })

  it('keeps expected_start_id when the signal drops after an online render (the queued End must not lose its Start)', () => {
    online = true
    const { container, rerender } = render(ui({ openStartId: 'st-A' }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    expect(startField(container)?.value).toBe('st-A')

    online = false
    rerender(ui({ openStartId: 'st-A' }))
    expect(startField(container)?.value).toBe('st-A')
  })

  it('omits expected_start_id on a shell cold-opened offline (its props are an old cache, not a live read)', () => {
    online = false
    const { container } = render(ui({ openStartId: 'st-A' }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    expect(startField(container)).toBeNull()
  })

  it('does not bring a saved draft\'s hours back onto a different open Start', () => {
    online = true
    draftRestored = { type: 'end', hours_rendered: '9', start_id: 'st-A' }
    const { container } = render(ui({ openStartId: 'st-B' }))
    expect(hours(container).value).toBe('4') // the auto-suggestion for the Start open now, not the draft's 9
  })

  it('does not bring back a draft saved without a Start id', () => {
    online = true
    draftRestored = { type: 'end', hours_rendered: '9' }
    const { container } = render(ui({ openStartId: 'st-B' }))
    expect(hours(container).value).toBe('4')
  })

  it('restores the draft hours when it was written for the Start that is open now', () => {
    online = true
    draftRestored = { type: 'end', hours_rendered: '9', start_id: 'st-B' }
    const { container } = render(ui({ openStartId: 'st-B' }))
    expect(hours(container).value).toBe('9')
  })

  it('refuses an End online when the open-Start read failed, but leaves an offline shell usable', () => {
    online = true
    const { container, rerender } = render(ui({ openStartUnreadable: false, defaultDetachmentId: 'd1' }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.change(hours(container), { target: { value: '4' } })
    expect((photoFiled() as HTMLButtonElement).disabled).toBe(false) // control: the same form is submittable
    rerender(ui({ openStartUnreadable: true, defaultDetachmentId: 'd1' }))
    expect(screen.getByText(/could not check your open Start/i)).toBeTruthy()
    expect((photoFiled() as HTMLButtonElement).disabled).toBe(true)

    online = false
    rerender(ui({ openStartUnreadable: true, defaultDetachmentId: 'd1' }))
    expect(screen.queryByText(/could not check your open Start/i)).toBeNull()
  })

  // FAILS IF a form cold-opened offline (liveRender false, so no expected_start_id is sent) suggests hours from the cached Start once the signal returns: the action then files them onto whatever Start is open now.
  it('does not suggest hours from cached props on a shell cold-opened offline, even after reconnecting', () => {
    online = false
    const { container, rerender } = render(ui({ openStartId: 'st-A' }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    online = true
    rerender(ui({ openStartId: 'st-A' }))
    expect(hours(container).value).toBe('')
    expect(screen.queryByText(/Auto-suggested/)).toBeNull()
  })

  // FAILS IF a draft written for Start A brings A's :photos draft onto the End of a different open Start B (the uploader mounts on the restored End type and the photo would satisfy B's required-photo check).
  it('drops the saved photo of a draft written for a different Start', () => {
    online = true
    const photoKey = draftKey('guard-soundoff', 'u1') + ':photos'
    writeDraft(photoKey, { urls: ['https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'] }, Date.now())
    draftRestored = { type: 'end', hours_rendered: '9', start_id: 'st-A' }
    render(ui({ openStartId: 'st-B' }))
    expect(readDraft(photoKey)).toBeNull()
  })

  // FAILS IF a failed open-Start read (no Start id reaches the form) or a cold-opened shell with an older cached Start deletes the saved photo of a shift that may still be open: only a live, successful read can confirm the mismatch.
  it('keeps the saved photo when the open Start could not be read, or when only a cold-opened cache disagrees', () => {
    const photoKey = draftKey('guard-soundoff', 'u1') + ':photos'
    const photo = { urls: ['https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'] }
    draftRestored = { type: 'end', hours_rendered: '9', start_id: 'st-A' }

    online = true
    writeDraft(photoKey, photo, Date.now())
    render(ui({ openStartId: null, openStartUnreadable: true }))
    expect(readDraft(photoKey)).not.toBeNull()
    cleanup()

    online = false
    writeDraft(photoKey, photo, Date.now())
    render(ui({ openStartId: 'st-B' }))
    expect(readDraft(photoKey)).not.toBeNull()
  })

  // FAILS IF an End restored from a draft on a cold-opened shell loses its Start id: it would then be filed (online or from the queue) onto whatever Start is open when it is sent.
  it('carries the restored draft\'s Start id on a cold-opened shell', () => {
    online = false
    draftRestored = { type: 'end', hours_rendered: '9', start_id: 'st-A' }
    const { container } = render(ui({ openStartId: 'st-A' }))
    expect(hours(container).value).toBe('9')
    expect(startField(container)?.value).toBe('st-A')
  })

  // FAILS IF the online End is allowed once a shell rendered after a failed open-Start read (cold-opened offline) reconnects: it files with no verified Start and no required reason.
  it('refuses an End online on an unreadable-Start shell that was cold-opened offline and then reconnected', () => {
    online = false
    const { rerender } = render(ui({ openStartUnreadable: true, defaultDetachmentId: 'd1' }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    expect(screen.queryByText(/could not check your open Start/i)).toBeNull() // offline: usable
    online = true
    rerender(ui({ openStartUnreadable: true, defaultDetachmentId: 'd1' }))
    expect(screen.getByText(/could not check your open Start/i)).toBeTruthy()
    expect((photoFiled() as HTMLButtonElement).disabled).toBe(true)
  })

  // FAILS IF an End draft kept because its Start cannot be verified (cold-opened shell, or a failed open-Start read) is rewritten by the 500 ms autosave with blank hours or another Start id (the guard's typed hours and reasons are lost and, on the next live read, the photo is deleted as a "different Start"), or if the End can then be sent without the draft's own Start id.
  it.each([
    ['a shell cold-opened offline with another cached Start', false, { openStartId: 'st-B' }],
    ['a live render whose open-Start read failed', true, { openStartId: null, openStartUnreadable: true }],
  ])('keeps the whole draft pinned to its own Start through the autosave on %s', async (_label, isOnlineNow, props) => {
    vi.useFakeTimers()
    realDraft = true
    online = isOnlineNow
    const key = draftKey('guard-soundoff', 'u1')
    const photoKey = key + ':photos'
    const draft = { type: 'end', hours_rendered: '9', extension_reason: 'ext', undertime_reason: 'und', start_id: 'st-A' }
    writeDraft(key, draft, Date.now())
    writeDraft(photoKey, { urls: ['https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'] }, Date.now())
    const { container } = render(ui(props))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(readDraft(key)?.data).toEqual(draft)
    expect(readDraft(photoKey)).not.toBeNull()
    expect(hours(container).value).toBe('9')
    expect(startField(container)?.value).toBe('st-A')
  })

  // FAILS IF a fresh End on a shell cold-opened offline (no restored draft, so it sends no expected_start_id) is autosaved with the cached Start's id: reopening online while another Start is open then reads the draft as another shift's, deleting the photo and dropping the hours.
  it('autosaves an unbound End draft on a cold-opened shell, and a later live read of another Start keeps its photo and hours', async () => {
    vi.useFakeTimers()
    localStorage.clear() // the earlier tests leave their drafts behind: this End must start with no restored draft
    realDraft = true
    online = false
    const key = draftKey('guard-soundoff', 'u1')
    const photoKey = key + ':photos'
    writeDraft(photoKey, { urls: ['https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'] }, Date.now())
    const first = render(ui({ openStartId: 'st-A' }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.change(hours(first.container), { target: { value: '7' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(readDraft(key)?.data).toMatchObject({ type: 'end', hours_rendered: '7', start_id: '' })
    cleanup()

    online = true
    const { container } = render(ui({ openStartId: 'st-B' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(readDraft(photoKey)).not.toBeNull()
    expect(hours(container).value).toBe('7')
    expect(startField(container)?.value).toBe('st-B')
  })

  // FAILS IF, when a failed open-Start read is followed in place (same mounted form) by a successful read of another Start, the draft's hours and reasons stay in state: they would be filed against the new Start's expected_start_id.
  it('clears a restored draft\'s hours, reasons and Start when an in-place refresh shows a different open Start', () => {
    online = true
    draftRestored = { type: 'end', hours_rendered: '9', extension_reason: 'ext', undertime_reason: 'und', start_id: 'st-A' }
    const { container, rerender } = render(ui({ openStartId: null, openStartUnreadable: true }))
    expect(hours(container).value).toBe('9')
    rerender(ui({ openStartId: 'st-B', openStartUnreadable: false }))
    expect(startField(container)?.value).toBe('st-B')
    expect(hours(container).value).not.toBe('9')
    expect(screen.queryByDisplayValue('ext')).toBeNull()
    expect(screen.queryByDisplayValue('und')).toBeNull()
  })

  // FAILS IF an unbound draft restored against live Start A keeps its hours and reasons when an in-place refresh then shows Start B: they would be filed with B's expected_start_id.
  it('clears an unbound draft\'s values once it was restored against Start A and an in-place refresh shows Start B', () => {
    online = true
    draftRestored = { type: 'end', hours_rendered: '9', extension_reason: 'ext', undertime_reason: 'und', start_id: '' }
    const { container, rerender } = render(ui({ openStartId: 'st-A' }))
    expect(hours(container).value).toBe('9')
    expect(startField(container)?.value).toBe('st-A')
    rerender(ui({ openStartId: 'st-B' }))
    expect(startField(container)?.value).toBe('st-B')
    expect(hours(container).value).not.toBe('9')
    expect(screen.queryByDisplayValue('ext')).toBeNull()
    expect(screen.queryByDisplayValue('und')).toBeNull()
  })

  // FAILS IF an unbound draft restored on a live read with NO open Start is bound to "no Start": a later in-place render showing Start B would then wipe the guard's unsent End, photo and reasons.
  it('keeps an unbound draft whole when a live read with no open Start is followed in place by Start B', () => {
    online = true
    const photoKey = draftKey('guard-soundoff', 'u1') + ':photos'
    writeDraft(photoKey, { urls: ['https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'] }, Date.now())
    draftRestored = { type: 'end', hours_rendered: '9', extension_reason: 'ext', undertime_reason: 'und', start_id: '' }
    const { container, rerender } = render(ui({ openStartId: null }))
    expect(hours(container).value).toBe('9')
    rerender(ui({ openStartId: 'st-B' }))
    expect(readDraft(photoKey)).not.toBeNull()
    expect(hours(container).value).toBe('9')
  })

  // FAILS IF an in-place prop change writes the mount-time draft over what the guard typed since (an unbound draft restored with no open Start, then a Start appears).
  it('keeps the hours and reason typed since the restore when an in-place refresh shows a Start', () => {
    online = true
    draftRestored = { type: 'end', hours_rendered: '9', extension_reason: 'ext', undertime_reason: 'und', start_id: '' }
    const post = { defaultDetachmentId: 'd1', detachments: [{ id: 'd1', name: 'Demo Post', city: null, area: null, prescribed_ds: 8 }] }
    const { container, rerender } = render(ui({ ...post, openStartId: null }))
    fireEvent.click(container.querySelector('input[name="shift"][value="DS"]')!)
    fireEvent.change(hours(container), { target: { value: '10' } })
    fireEvent.change(screen.getByDisplayValue('ext'), { target: { value: 'ext rewritten' } })
    rerender(ui({ ...post, openStartId: 'st-B' }))
    expect(hours(container).value).toBe('10')
    expect(screen.getByDisplayValue('ext rewritten')).toBeTruthy()
    expect(startField(container)?.value).toBe('st-B')
  })

  // FAILS IF the good read that follows a failed one (same Start) puts the draft's old hours back over the guard's correction.
  it('keeps the corrected hours when a failed open-Start read is followed by a good read of the draft\'s own Start', () => {
    online = true
    draftRestored = { type: 'end', hours_rendered: '9', start_id: 'st-A' }
    const { container, rerender } = render(ui({ openStartId: null, openStartUnreadable: true }))
    fireEvent.change(hours(container), { target: { value: '10' } })
    rerender(ui({ openStartId: 'st-A' }))
    expect(hours(container).value).toBe('10')
  })

  // FAILS IF, after a Start A draft was cleared for Start B, a failed read pins the End back to A and re-applies A's values over the hours typed for B.
  it('stays on the new Start, keeping its typed hours, through a failed read after a mismatch', () => {
    online = true
    draftRestored = { type: 'end', hours_rendered: '9', start_id: 'st-A' }
    const { container, rerender } = render(ui({ openStartId: 'st-A' }))
    rerender(ui({ openStartId: 'st-B' }))
    fireEvent.change(hours(container), { target: { value: '7' } })
    rerender(ui({ openStartId: null, openStartUnreadable: true }))
    expect(startField(container)?.value).toBe('st-B')
    expect(hours(container).value).toBe('7')
    rerender(ui({ openStartId: 'st-B' }))
    expect(hours(container).value).toBe('7')
  })

  // FAILS IF an in-place change of the open Start switches the type back to the draft's End, or deletes the photo now on screen (it belongs to the Start of Duty being filed).
  it('leaves a switch to Start of Duty and its photo alone when the open Start changes in place', () => {
    online = true
    const photoKey = draftKey('guard-soundoff', 'u1') + ':photos'
    draftRestored = { type: 'end', hours_rendered: '9', start_id: 'st-A' }
    const { rerender } = render(ui({ openStartId: 'st-A' }))
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    writeDraft(photoKey, { urls: ['https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/b.jpg'] }, Date.now())
    rerender(ui({ openStartId: 'st-B' }))
    expect((screen.getByLabelText('Start of Duty') as HTMLInputElement).checked).toBe(true)
    expect(readDraft(photoKey)).not.toBeNull()
  })

  // FAILS IF an End already shown against live Start A loses that id on a later failed read: the autosave re-saves the draft unbound and an offline End is queued with no expected_start_id.
  it.each([
    ['a stored unbound End draft', true],
    ['a freshly typed End', false],
  ])('keeps Start A on %s when a later open-Start read fails', async (_label, stored) => {
    vi.useFakeTimers()
    localStorage.clear()
    realDraft = true
    online = true
    const key = draftKey('guard-soundoff', 'u1')
    if (stored) writeDraft(key, { type: 'end', hours_rendered: '9', extension_reason: '', undertime_reason: '', start_id: '' }, Date.now())
    const { container, rerender } = render(ui({ openStartId: 'st-A' }))
    if (!stored) fireEvent.click(screen.getByLabelText('End of Duty'))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    rerender(ui({ openStartId: null, openStartUnreadable: true }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(readDraft(key)?.data).toMatchObject({ type: 'end', start_id: 'st-A' })
    expect(startField(container)?.value).toBe('st-A')
  })

  // FAILS IF an End typed with no restored draft keeps its hours and photo when an in-place refresh shows a different open Start: they would be filed with B's expected_start_id.
  it('clears a freshly typed End\'s hours and photo when an in-place refresh shows a different open Start', () => {
    online = true
    const photoKey = draftKey('guard-soundoff', 'u1') + ':photos'
    const { container, rerender } = render(ui({ openStartId: 'st-A' }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.change(hours(container), { target: { value: '7' } })
    writeDraft(photoKey, { urls: ['https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'] }, Date.now())
    rerender(ui({ openStartId: 'st-B' }))
    expect(hours(container).value).not.toBe('7')
    expect(readDraft(photoKey)).toBeNull()
    expect(startField(container)?.value).toBe('st-B')
  })

  // FAILS IF the photo of an End draft saved without a start_id key, opened while the open Start cannot be read, survives the first good read: it would satisfy that Start's required-photo check.
  it('drops the photo of a draft with no start_id at the first good read after a failed one', () => {
    online = true
    const photoKey = draftKey('guard-soundoff', 'u1') + ':photos'
    writeDraft(photoKey, { urls: ['https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'] }, Date.now())
    draftRestored = { type: 'end', hours_rendered: '9' }
    const { rerender } = render(ui({ openStartId: null, openStartUnreadable: true }))
    expect(readDraft(photoKey)).not.toBeNull()
    rerender(ui({ openStartId: 'st-B' }))
    expect(readDraft(photoKey)).toBeNull()
  })
})
