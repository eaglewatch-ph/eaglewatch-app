import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

// A photo that errored (e.g. offline) must NOT stop the wizard: Step 1 lets the guard on, the final Submit stays enabled, the
// offline path queues the report with the photo's Blob (pendingPhotos), and the online path shows "Finish or remove the photo
// first" through the helper's `blocked` answer (#2080).
const submitSAInspectionSP = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const enqueue = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../../actions', () => ({ submitSAInspectionSP, getGuardSoundoffNoncompliance: vi.fn(async () => ({ ok: true, data: [] })), getGuardIncorrectSoundoffs: vi.fn(async () => ({ ok: true, data: [] })) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({
  fetchFilingCheck: vi.fn(), fetchFilingKinds: vi.fn(async () => new Set()), cachedFilingKindOff: () => false,
}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline, useOnlineStatus: () => isOnline() }))
vi.mock('@/lib/offline/queue', () => ({ enqueue, noteSaveSucceeded: vi.fn() }))
vi.mock('@/lib/offline/queued-toast', () => ({ showQueuedToast: vi.fn() }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/lib/forms/use-controlled-draft', () => ({ useControlledDraft: () => ({ restored: null, restoredAt: null, clear: vi.fn() }) }))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ rpc: async () => ({ data: [] }) }) }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => <button type="button">capture location</button> }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => <input name="detachment_id" aria-label="detachment" defaultValue="d1" /> }))
vi.mock('@/components/reports/GuardPicker', () => ({ default: () => <input name="guard_name" aria-label="guard" defaultValue="g1" /> }))
vi.mock('@/components/reports/DeviationPicker', () => ({ default: () => <input name="uniform_hygiene_deviations" aria-label="deviations" defaultValue="none" /> }))
// One tappable stand-in per rating so the test can fill every required rating of Steps 2-3.
vi.mock('@/components/reports/RatingInput', () => ({ default: ({ name, onChange }: { name: string; onChange?: (v: number) => void }) => <button type="button" data-rating={name} onClick={() => onChange?.(5)}>{name}</button> }))
vi.mock('@/components/reports/MiniIncidentTable', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', async () => await import('@/__tests__/helpers/errored-photo-uploader'))
// Spy on the AI wording review: online with a failed photo it must not start (it would spend a check) before the block (R1-F2).
const fileWithReview = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/useFilingReview', async (orig) => {
  const m = await orig<typeof import('@/components/reports/ai-grammar/useFilingReview')>()
  return { ...m, fileWithReview: (...a: Parameters<typeof m.fileWithReview>) => { fileWithReview(...a); return m.fileWithReview(...a) } }
})

import { ERRORED_PHOTO, photoError } from '@/__tests__/helpers/errored-photo-uploader'
import SAInspectionSPForm from '../SAInspectionSPForm'

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const field = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLTextAreaElement
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } })
const next = () => fireEvent.click(screen.getByRole('button', { name: /Next/ }))
const alertText = () => document.querySelector('.bg-red-50')?.textContent ?? ''
const submitBtn = () => document.querySelector('button[type="submit"]') as HTMLButtonElement | null

// Step 1 (visit + photo) -> Step 2 -> Step 3 -> the audit step that holds the Submit button.
async function walkToSubmit() {
  render(<SAInspectionSPForm detachments={[]} guards={[]} minsSinceLast={null} todayPht="2026-11-04" userId="u1" />)
  await flush()
  type('place_of_origin', 'Makati'); type('travel_time_mins', '30'); type('time_spent_mins', '60')
  type('start_time', '08:00'); type('end_time', '09:00')
  next()
  for (const b of document.querySelectorAll('button[data-rating]')) fireEvent.click(b)
  next(); next()
  type('cctv_defective_count', '0'); type('dvr_defective_count', '0'); type('parking_slots_count', '4')
  type('rm_mic_concerns', 'walang reklamo'); type('sa_recommendation', 'dagdagan ang roving')
}

beforeEach(() => {
  vi.clearAllMocks()
  photoError.kind = 'network'
  isOnline.mockReturnValue(true)
  submitSAInspectionSP.mockResolvedValue({})
})

describe('SAInspectionSPForm (Planet Sports) — a photo that errored', () => {
  it('online: Step 1 still asks for a photo that uploaded', async () => {
    render(<SAInspectionSPForm detachments={[]} guards={[]} minsSinceLast={null} todayPht="2026-11-04" userId="u1" />)
    await flush()
    type('place_of_origin', 'Makati'); type('travel_time_mins', '30'); type('time_spent_mins', '60')
    type('start_time', '08:00'); type('end_time', '09:00')
    next()
    expect(alertText()).toContain('A photo is required')
  })

  it('leaves Submit enabled (offline, the errored photo rides the queue)', async () => {
    isOnline.mockReturnValue(false)
    await walkToSubmit()
    expect(submitBtn()).not.toBeNull()
    expect(submitBtn()).not.toBeDisabled()
  })

  it('offline: submit queues the report with the photo Blob in pendingPhotos', async () => {
    isOnline.mockReturnValue(false)
    await walkToSubmit()
    fireEvent.submit(document.querySelector('form')!)
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    const item = (enqueue.mock.calls[0] as unknown as [{ pendingPhotos: Array<{ blob: File }> }])[0]
    expect(item.pendingPhotos).toHaveLength(1)
    expect(item.pendingPhotos[0].blob).toBe(ERRORED_PHOTO)
    expect(submitSAInspectionSP).not.toHaveBeenCalled()
  })

  // R1-F2: a failed photo is answered BEFORE the AI wording review, so no check is spent and the guard is not held.
  it('online: a failed photo is blocked before the AI wording review starts', async () => {
    isOnline.mockReturnValue(false)
    await walkToSubmit()
    isOnline.mockReturnValue(true)
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText('Finish or remove the photo first, then submit.')).toBeInTheDocument()
    expect(fileWithReview).not.toHaveBeenCalled()
  })
  it('online: a submit that reaches the end is blocked with the photo message and never calls the action', async () => {
    isOnline.mockReturnValue(false)
    await walkToSubmit()
    isOnline.mockReturnValue(true)                  // the signal came back before the guard tapped Submit
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText('Finish or remove the photo first, then submit.')).toBeInTheDocument()
    expect(submitSAInspectionSP).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })
  // An error a retry will not fix (here: too large) can never ride the queue, so Step 1 keeps asking for a photo that uploaded, even offline.
  it.each([['online', true], ['offline', false]])('%s, an unsendable photo error: Step 1 still asks for a photo that uploaded', async (_l, onLine) => {
    photoError.kind = 'unsendable'
    isOnline.mockReturnValue(onLine)
    render(<SAInspectionSPForm detachments={[]} guards={[]} minsSinceLast={null} todayPht="2026-11-04" userId="u1" />)
    await flush()
    type('place_of_origin', 'Makati'); type('travel_time_mins', '30'); type('time_spent_mins', '60')
    type('start_time', '08:00'); type('end_time', '09:00')
    next()
    expect(alertText()).toContain('A photo is required')
    expect(submitBtn()).toBeNull()
    expect(enqueue).not.toHaveBeenCalled()
  })
})
