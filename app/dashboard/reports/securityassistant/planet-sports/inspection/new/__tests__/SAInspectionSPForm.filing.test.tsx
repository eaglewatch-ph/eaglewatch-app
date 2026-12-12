import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { fileWithReview as FileWithReviewFn } from '@/components/reports/ai-grammar/useFilingReview'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

type FileWithReview = typeof FileWithReviewFn
const submitSAInspectionSP = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const push = vi.hoisted(() => vi.fn())
const review = vi.hoisted(() => ({ fn: null as null | FileWithReview }))   // a test that sets fn replaces the AI wording review: it writes into the same fd the action receives
const offline = vi.hoisted(() => ({ queue: false, item: null as null | { payload: Array<[string, string]> } }))   // queue ⇒ the wrapper takes the offline branch and keeps the built queue item
const draft = vi.hoisted(() => ({ restoredAt: null as number | null, clear: vi.fn(), snapshot: null as Record<string, unknown> | null }))   // restoredAt set ⇒ the wizard shows the restored-draft banner
vi.mock('../../actions', () => ({ submitSAInspectionSP, getGuardSoundoffNoncompliance: vi.fn(async () => ({ ok: true, data: [] })), getGuardIncorrectSoundoffs: vi.fn(async () => ({ ok: true, data: [] })) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('@/components/reports/ai-grammar/useFilingReview', async (orig) => {
  const actual = await orig<typeof import('@/components/reports/ai-grammar/useFilingReview')>()
  return { ...actual, fileWithReview: (...a: Parameters<typeof actual.fileWithReview>) => (review.fn ? review.fn(...a) : actual.fileWithReview(...a)) }
})
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline, useOnlineStatus: () => true }))
// the real wrapper reaches IndexedDB; the online path is all this test needs
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({ submitWithOfflineFallback: async (o: { online: () => Promise<void>; buildQueueItem: () => { payload: Array<[string, string]> } }) => {
  if (offline.queue) { offline.item = o.buildQueueItem(); return { queued: true } }
  await o.online(); return {}
} }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/lib/forms/use-controlled-draft', () => ({ useControlledDraft: (snap: Record<string, unknown>) => ({ restored: (draft.snapshot = snap, null), restoredAt: draft.restoredAt, clear: draft.clear }) }))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ rpc: async () => ({ data: [] }) }) }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => <button type="button">capture location</button> }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => <input name="detachment_id" aria-label="detachment" defaultValue="d1" /> }))
vi.mock('@/components/reports/GuardPicker', () => ({ default: () => <input name="guard_name" aria-label="guard" defaultValue="g1" /> }))
vi.mock('@/components/reports/DeviationPicker', () => ({ default: () => <input name="uniform_hygiene_deviations" aria-label="deviations" defaultValue="none" /> }))
vi.mock('@/components/reports/RatingInput', () => ({ default: ({ name }: { name: string }) => <input type="hidden" name={name} /> }))
vi.mock('@/components/reports/MiniIncidentTable', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => <input type="file" aria-label="photo" /> }))

import SAInspectionSPForm from '../SAInspectionSPForm'

const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const submit = () => fireEvent.submit(document.querySelector('form')!)
const field = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLTextAreaElement
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } })
const TODAY = '2026-11-04'
const renderForm = () => render(<SAInspectionSPForm detachments={[]} guards={[]} minsSinceLast={null} todayPht={TODAY} userId="u1" />)
// validateStep(3) runs before the lock: the five required audit fields must be filled for the submit to proceed
const fillAudit = () => {
  type('cctv_defective_count', '0'); type('dvr_defective_count', '0'); type('parking_slots_count', '4')
  type('rm_mic_concerns', 'walang reklamo'); type('sa_recommendation', 'dagdagan ang roving')
}

beforeEach(() => {
  vi.clearAllMocks()
  isOnline.mockReturnValue(true)
  draft.restoredAt = null
  draft.snapshot = null
  offline.queue = false
  offline.item = null
  submitSAInspectionSP.mockResolvedValue({})
})

describe('SAInspectionSPForm (Planet Sports) — the wizard is locked from Submit through the kinds read and the save', () => {
  // MUTATION: delete the `<fieldset disabled={busy}>` around the four steps -> red (the narrative, the numbers and the hidden steps' inputs stay editable and a later edit is silently dropped).
  it('every input of every step is locked from Submit through the kinds read; the save carries the text typed before Submit', async () => {
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))   // not Once: the hook's mount effect also calls it
    renderForm()
    fillAudit()
    expect(field('rm_mic_concerns')).not.toBeDisabled()
    submit(); await flush()
    expect(document.querySelector('form')!.className).not.toContain('hidden')      // the checking step is not up yet: only the lock protects the text
    expect(field('rm_mic_concerns')).toBeDisabled()
    expect(field('sa_recommendation')).toBeDisabled()
    expect(field('cctv_defective_count')).toBeDisabled()                           // another control on the last step
    expect(field('place_of_origin')).toBeDisabled()                                // a control on a HIDDEN step: the lock covers every step
    expect(field('travel_time_mins')).toBeDisabled()
    expect(submitSAInspectionSP).not.toHaveBeenCalled()
    await act(async () => { resolveKinds(new Set()) })                              // Off ⇒ straight to the save
    await waitFor(() => expect(submitSAInspectionSP).toHaveBeenCalledTimes(1))
    const fd = submitSAInspectionSP.mock.calls[0][1] as FormData
    expect(fd.get('rm_mic_concerns')).toBe('walang reklamo')
    expect(fd.get('sa_recommendation')).toBe('dagdagan ang roving')
    await waitFor(() => expect(field('rm_mic_concerns')).not.toBeDisabled())        // a finished (here: non-redirecting) save unlocks the form
  })

  // MUTATION: drop `!busy` from the RestoredDraftBanner condition -> red (Discard sits outside the locked fieldset, so it stays tappable during the kinds read and would clear the draft mid-save).
  it('a restored draft cannot be discarded from Submit through the kinds read', async () => {
    draft.restoredAt = Date.now() - 60_000
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))
    renderForm()
    fillAudit()
    expect(screen.getByRole('button', { name: 'Discard restored draft' })).toBeInTheDocument()
    submit(); await flush()
    expect(document.querySelector('form')!.className).not.toContain('hidden')      // the checking step is not up yet
    expect(screen.queryByRole('button', { name: 'Discard restored draft' })).toBeNull()
    await act(async () => { resolveKinds(new Set()) })
    await waitFor(() => expect(submitSAInspectionSP).toHaveBeenCalledTimes(1))
    expect((submitSAInspectionSP.mock.calls[0][1] as FormData).get('rm_mic_concerns')).toBe('walang reklamo')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discard restored draft' })).toBeInTheDocument())   // a finished (non-redirecting) save brings it back
    expect(draft.clear).not.toHaveBeenCalled()
  })
})

// Step 0 needs these before the visit check matters: detachment/guard come from the picker mocks, GPS from the super-admin mock.
const fillStep0Basics = () => { type('place_of_origin', 'Makati'); type('travel_time_mins', '30'); type('time_spent_mins', '60') }
const next = () => fireEvent.click(screen.getByRole('button', { name: /Next/ }))
const alertText = () => document.querySelector('.bg-red-50')?.textContent ?? ''
const PHOTO_ERR = 'A photo is required'   // the photo mock never uploads, so reaching this error proves the visit check passed

const renderAdmin = () => render(<SAInspectionSPForm detachments={[]} guards={[]} minsSinceLast={null} todayPht={TODAY} isAdmin userId="u1" />)

describe('SAInspectionSPForm — visit dates', () => {
  it('defaults Visit Date to the server-provided today, limited to the last 7 days, and posts the version marker', () => {
    renderForm()
    expect(field('visit_date').value).toBe(TODAY)
    expect((field('visit_date') as HTMLInputElement).max).toBe(TODAY)
    expect((field('visit_date') as HTMLInputElement).min).toBe('2026-10-28')
    expect(field('end_date').value).toBe(TODAY)
    expect(field('visit_fields_v').value).toBe('1')
  })

  // MUTATION: drop the +1 day branch in VisitSpanFields -> red.
  it('End Date follows Visit Date, bumps to the next day for an overnight pair, and resets when the times change back', () => {
    renderForm()
    type('visit_date', '2026-11-02')
    expect(field('end_date').value).toBe('2026-11-02')
    type('start_time', '23:30'); type('end_time', '00:30')
    expect(field('end_date').value).toBe('2026-11-03')
    expect(screen.getByTestId('visit-duration')).toHaveTextContent('1 h 0 min (overnight)')
    type('end_time', '23:45')
    expect(field('end_date').value).toBe('2026-11-02')
    expect(screen.getByTestId('visit-duration')).toHaveTextContent('0 h 15 min')
    expect(screen.getByTestId('visit-duration')).not.toHaveTextContent('overnight')
  })

  it('an edited End Date is no longer bumped', () => {
    renderForm()
    type('start_time', '23:30'); type('end_time', '00:30')
    type('end_date', '2026-11-04')
    type('end_time', '23:45')
    expect(field('end_date').value).toBe('2026-11-04')
  })

  // MUTATION: remove the confirmation branch from validateVisitFormValues -> red.
  it('a visit over 6 h needs the confirmation ticked before step 0 passes', () => {
    renderForm(); fillStep0Basics()
    type('start_time', '08:00'); type('end_time', '15:00')
    const box = screen.getByLabelText('Yes, this visit really took 7 h 0 min') as HTMLInputElement
    next()
    expect(alertText()).toContain('confirm this visit really took 7 h 0 min')
    fireEvent.click(box)
    expect(field('visit_long_confirmed')).toBeChecked()
    next()
    expect(alertText()).toContain(PHOTO_ERR)
  })

  it('a visit of 6 h or less shows no confirmation box', () => {
    renderForm()
    type('start_time', '08:00'); type('end_time', '14:00')
    expect(field('visit_long_confirmed')).toBeNull()
  })

  it('a visit over 12 h is blocked', () => {
    renderForm(); fillStep0Basics()
    type('start_time', '06:00'); type('end_time', '19:00')
    next()
    expect(alertText()).toContain("can't be longer than 12 hours")
  })

  it('a Visit Date older than 7 days or in the future is blocked', () => {
    renderForm(); fillStep0Basics()
    type('start_time', '08:00'); type('end_time', '09:00')
    type('visit_date', '2026-10-20'); next()
    expect(alertText()).toContain('more than 7 days ago')
    type('visit_date', '2026-11-05'); next()
    expect(alertText()).toContain('in the future')
  })

  it('an admin may back-date past 7 days but not into the future', () => {
    renderAdmin(); fillStep0Basics()
    type('start_time', '08:00'); type('end_time', '09:00')
    type('visit_date', '2026-10-01'); next()
    expect(alertText()).toContain(PHOTO_ERR)
    type('visit_date', '2026-11-05'); next()
    expect(alertText()).toContain('in the future')
  })

  it('a normal same-day visit passes the dates check', () => {
    renderForm(); fillStep0Basics()
    type('start_time', '08:00'); type('end_time', '09:00')
    next()
    expect(alertText()).toContain(PHOTO_ERR)
  })

  it('a Time Spent that disagrees with the typed span shows a hint that never blocks the step', () => {
    renderForm(); fillStep0Basics()   // Time Spent = 60
    expect(screen.queryByTestId('visit-time-spent-hint')).toBeNull()
    type('start_time', '23:30'); type('end_time', '01:30')   // 2 h overnight
    expect(screen.getByTestId('visit-time-spent-hint')).toHaveTextContent(
      'Time Spent says 1 h 0 min, but the visit times add up to 2 h 0 min.',
    )
    next()
    expect(alertText()).toContain(PHOTO_ERR)   // the visit check still passed: the hint is advisory
    type('time_spent_mins', '120')
    expect(screen.queryByTestId('visit-time-spent-hint')).toBeNull()
  })

  // MUTATION: add visit_date to the useControlledDraft snapshot -> red.
  it('the draft snapshot carries none of the visit facts', () => {
    renderForm()
    expect(draft.snapshot).not.toBeNull()
    for (const key of ['visit_date', 'end_date', 'start_time', 'end_time', 'visit_long_confirmed', 'visit_fields_v']) {
      expect(Object.keys(draft.snapshot!)).not.toContain(key)
    }
  })

  it('the online save carries the dates, the confirmation and the version marker', async () => {
    fetchFilingKinds.mockResolvedValue(new Set())
    renderForm(); fillAudit()
    type('start_time', '08:00'); type('end_time', '15:00')
    fireEvent.click(screen.getByLabelText(/Yes, this visit really took/))
    submit()
    await waitFor(() => expect(submitSAInspectionSP).toHaveBeenCalledTimes(1))
    const fd = submitSAInspectionSP.mock.calls[0][1] as FormData
    expect([fd.get('visit_date'), fd.get('end_date'), fd.get('start_time'), fd.get('end_time')]).toEqual([TODAY, TODAY, '08:00', '15:00'])
    expect(fd.get('visit_fields_v')).toBe('1')
    expect(fd.get('visit_long_confirmed')).toBe('on')
  })

  it('an offline-queued save carries the same fields in the queue payload', async () => {
    fetchFilingKinds.mockResolvedValue(new Set())
    offline.queue = true
    renderForm(); fillAudit()
    type('visit_date', '2026-11-02'); type('start_time', '23:30'); type('end_time', '00:30')
    submit()
    await waitFor(() => expect(offline.item).not.toBeNull())
    const payload = Object.fromEntries(offline.item!.payload)
    expect(payload).toMatchObject({ visit_date: '2026-11-02', end_date: '2026-11-03', start_time: '23:30', end_time: '00:30', visit_fields_v: '1' })
  })
})

// #2327: the SP store forms had the same shape as the det forms: a caught redirect + soft navigation, `finally { setBusy(false) }`, and a
// crypto.randomUUID() per tap. The id is now bound to the payload the server receives, i.e. AFTER the AI wording review has rewritten
// fields (so the key follows the final text, never the pre-review text).
describe('SAInspectionSPForm: one filing per unchanged submission (#2327)', () => {
  const redirectError = () => Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/x;307;' })
  const sentFd = (n: number) => submitSAInspectionSP.mock.calls[n][1] as FormData
  const idOf = (n: number) => sentFd(n).get('client_submission_id')
  // the Submit button only exists on the last wizard step: `busy` is read through the locked fieldset instead (the form is submitted directly)
  const unlocked = () => waitFor(() => expect(field('rm_mic_concerns')).not.toBeDisabled())
  beforeEach(() => { localStorage.clear(); review.fn = null; fetchFilingKinds.mockResolvedValue(new Set()) })

  // Catches: the live double-tap (Submit re-enabled after the soft navigation, a second tap files a second row).
  it('after a success redirect the button stays disabled and further submits never reach the action', async () => {
    submitSAInspectionSP.mockRejectedValue(redirectError())
    renderForm(); fillAudit()
    submit()
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    await flush()
    submit(); submit()
    await flush()
    expect(submitSAInspectionSP).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledTimes(1)
  })

  // Catches: a fresh crypto.randomUUID() per tap, which makes the existing idempotency index miss.
  it('a server error unlocks the form and an UNCHANGED retry sends the same client_submission_id', async () => {
    submitSAInspectionSP.mockResolvedValueOnce({ error: 'Could not save right now.' })
    renderForm(); fillAudit()
    submit()
    await waitFor(() => expect(submitSAInspectionSP).toHaveBeenCalledTimes(1))
    await unlocked()
    submit()
    await waitFor(() => expect(submitSAInspectionSP).toHaveBeenCalledTimes(2))
    expect(idOf(0)).toBeTruthy()
    expect(idOf(1)).toBe(idOf(0))
  })

  // Catches: an edited retry acknowledged by the earlier attempt's id (a lost-response write plus a failed enqueue would show "saved"
  // for an edit that never landed).
  it('an EDITED retry sends a NEW client_submission_id and the edited value', async () => {
    submitSAInspectionSP.mockResolvedValueOnce({ error: 'Could not save right now.' })
    renderForm(); fillAudit()
    submit()
    await waitFor(() => expect(submitSAInspectionSP).toHaveBeenCalledTimes(1))
    await unlocked()
    type('rm_mic_concerns', 'edited after the error')
    submit()
    await waitFor(() => expect(submitSAInspectionSP).toHaveBeenCalledTimes(2))
    expect(sentFd(1).get('rm_mic_concerns')).toBe('edited after the error')
    expect(idOf(1)).not.toBe(idOf(0))
  })

  // The AI review writes a fresh __grammar_token on every attempt, and its decisions metadata can change or vanish on a retry.
  // Catches: token / decision-metadata churn minting a new id on an unchanged retry (a second SP row), and, the other way, rewritten
  // final text keeping the old id (false "saved" for wording that was not stored).
  it('the key follows the FINAL text: a new grammar token or decisions alone keep the id, rewritten text mints a new one', async () => {
    let attempt = 0
    const decide = { decisions: 'accept-1', text: 'dagdagan ang roving' }
    review.fn = async (_filing: unknown, { fd }: { fd: FormData }) => {
      fd.set('rm_mic_concerns', decide.text)
      fd.set('__grammar_token', `token-${++attempt}`)
      fd.set('__grammar_decisions', decide.decisions)
      return 'proceed'
    }
    submitSAInspectionSP.mockResolvedValue({ error: 'Could not save right now.' })
    renderForm(); fillAudit()
    for (let i = 0; i < 3; i++) {
      if (i === 1) { decide.decisions = 'decline-1'; decide.text = 'walang reklamo' }   // the writer declined the suggestion this time
      if (i === 2) { decide.decisions = 'decline-2' }   // same text again, only the token and decisions differ
      submit()
      await waitFor(() => expect(submitSAInspectionSP).toHaveBeenCalledTimes(i + 1))
      await unlocked()
    }
    expect(sentFd(0).get('__grammar_token')).not.toBe(sentFd(2).get('__grammar_token'))
    expect(idOf(1)).not.toBe(idOf(0))   // rewritten text
    expect(idOf(2)).toBe(idOf(1))       // identical text, only the token and decisions churned
  })
})
