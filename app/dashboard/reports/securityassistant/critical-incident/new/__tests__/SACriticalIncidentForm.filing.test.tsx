import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

const submitSACriticalIncident = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const flushDraft = vi.hoisted(() => vi.fn())    // records whether the controls were still enabled when it ran
const draft = vi.hoisted(() => ({ restoredAt: null as number | null, discard: vi.fn() }))   // restoredAt set ⇒ the form shows the restored-draft banner
vi.mock('../../actions', () => ({ submitSACriticalIncident }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
// the real wrapper reaches IndexedDB; the online path is all this test needs
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({ submitWithOfflineFallback: async (o: { online: () => Promise<void> }) => { await o.online(); return {} } }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => <select name="incident_type" aria-label="classification" defaultValue=""><option value="">-</option></select> }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => <button type="button">capture location</button> }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => <input name="detachment_id" aria-label="detachment" defaultValue="d1" /> }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => <input type="file" aria-label="upload" /> }))
vi.mock('@/lib/forms/use-native-draft', () => ({ useNativeDraft: () => ({ restoredAt: draft.restoredAt, discard: draft.discard, clear: () => {}, flush: flushDraft }) }))
vi.mock('@/lib/forms/draft-storage', () => ({ draftKey: (...a: string[]) => a.join(':'), readDraft: () => null, writeDraft: () => true, removeDraft: () => {} }))

import SACriticalIncidentForm from '../SACriticalIncidentForm'

const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const submit = () => fireEvent.submit(document.querySelector('form')!)
const textarea = (name: string) => document.querySelector(`textarea[name="${name}"]`) as HTMLTextAreaElement
const type = (name: string, value: string) => fireEvent.change(textarea(name), { target: { value } })
const renderForm = () => render(<SACriticalIncidentForm detachments={[]} userId="u1" />)

beforeEach(() => {
  vi.clearAllMocks()
  flushDraft.mockReset()
  draft.restoredAt = null
  isOnline.mockReturnValue(true)
  submitSACriticalIncident.mockResolvedValue({})
})

describe('SACriticalIncidentForm — the form is locked from Submit through the kinds read and the save', () => {
  // MUTATION: delete the `<fieldset disabled={busy}>` wrapper -> red (the narrative, minutes and classification stay editable and a later edit is silently dropped).
  it('every input is locked from Submit through the kinds read; the save carries the text typed before Submit', async () => {
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))   // not Once: the hook's mount effect also calls it
    renderForm()
    type('who_text', 'ako po'); type('what_text', 'nagkaroon ng nakawan sa store')
    expect(textarea('what_text')).not.toBeDisabled()
    submit(); await flush()
    expect(document.querySelector('form')!.className).not.toContain('hidden')      // the checking step is not up yet: only the lock protects the text
    expect(textarea('what_text')).toBeDisabled()
    expect(textarea('recommendation')).toBeDisabled()
    expect(document.querySelector('input[name="time_spent_mins"]')).toBeDisabled()
    expect(screen.getByLabelText('classification')).toBeDisabled()
    expect(screen.getByRole('button', { name: /30 min/i })).toBeDisabled()
    expect(submitSACriticalIncident).not.toHaveBeenCalled()
    await act(async () => { resolveKinds(new Set()) })                              // Off ⇒ straight to the save
    await waitFor(() => expect(submitSACriticalIncident).toHaveBeenCalledTimes(1))
    const fd = submitSACriticalIncident.mock.calls[0][1] as FormData
    expect(fd.get('what_text')).toBe('nagkaroon ng nakawan sa store')
    expect(fd.get('who_text')).toBe('ako po')
    await waitFor(() => expect(textarea('what_text')).not.toBeDisabled())          // a finished (here: non-redirecting) save unlocks the form
  })

  // MUTATION: drop the `flushDraft()` call in handleSubmit -> red (never called); a call placed after `setBusy(true)` does not go red here, because the lock only lands on the next render.
  it('flushes the pending draft edit while the controls are still enabled', async () => {
    const enabledWhenFlushed: boolean[] = []
    flushDraft.mockImplementation(() => { enabledWhenFlushed.push(!textarea('what_text').disabled) })
    fetchFilingKinds.mockResolvedValue(new Set())
    renderForm()
    type('who_text', 'ako po'); type('what_text', 'nagkaroon ng nakawan')
    submit(); await flush()
    expect(flushDraft).toHaveBeenCalledTimes(1)
    expect(flushDraft).toHaveBeenCalledWith(true)                              // #776: at Submit, another tab's draft is left alone
    expect(enabledWhenFlushed).toEqual([true])
    await waitFor(() => expect(submitSACriticalIncident).toHaveBeenCalledTimes(1))
  })

  // MUTATION: drop `!busy` from the RestoredDraftBanner condition -> red (Discard sits outside the locked fieldset, so it stays tappable during the kinds read and would wipe the draft mid-save).
  it('a restored draft cannot be discarded from Submit through the kinds read', async () => {
    draft.restoredAt = Date.now() - 60_000
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))
    renderForm()
    type('who_text', 'ako po'); type('what_text', 'nagkaroon ng nakawan sa store')
    expect(screen.getByRole('button', { name: 'Discard restored draft' })).toBeInTheDocument()
    submit(); await flush()
    expect(document.querySelector('form')!.className).not.toContain('hidden')      // the checking step is not up yet
    expect(screen.queryByRole('button', { name: 'Discard restored draft' })).toBeNull()
    await act(async () => { resolveKinds(new Set()) })
    await waitFor(() => expect(submitSACriticalIncident).toHaveBeenCalledTimes(1))
    expect((submitSACriticalIncident.mock.calls[0][1] as FormData).get('what_text')).toBe('nagkaroon ng nakawan sa store')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discard restored draft' })).toBeInTheDocument())   // a finished (non-redirecting) save brings it back
    expect(draft.discard).not.toHaveBeenCalled()
  })
})
