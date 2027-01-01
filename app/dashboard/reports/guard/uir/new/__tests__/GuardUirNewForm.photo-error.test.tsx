import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

// A photo that errored (e.g. offline) must NOT grey out Submit: the offline path queues the report with the photo's Blob
// (pendingPhotos), and the online path shows "Finish or remove the photo first" through the helper's `blocked` answer (#2080).
const submitGuardUIR = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const enqueue = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../../actions', () => ({ submitGuardUIR }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({
  fetchFilingCheck: vi.fn(), fetchFilingKinds: vi.fn(async () => new Set()), cachedFilingKindOff: () => false,
}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
vi.mock('@/lib/offline/queue', () => ({ enqueue, noteSaveSucceeded: vi.fn() }))
vi.mock('@/lib/offline/queued-toast', () => ({ showQueuedToast: vi.fn() }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => <select name="incident_type" aria-label="classification" defaultValue=""><option value="">-</option></select> }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => <button type="button">capture location</button> }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => <input name="detachment_id" aria-label="detachment" defaultValue="d1" /> }))
vi.mock('@/components/reports/EagerUploader', async () => await import('@/__tests__/helpers/errored-photo-uploader'))
// Spy on the AI wording review: online with a failed photo it must not start (it would spend a check) before the block (R1-F2).
const fileWithReview = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/useFilingReview', async (orig) => {
  const m = await orig<typeof import('@/components/reports/ai-grammar/useFilingReview')>()
  return { ...m, fileWithReview: (...a: Parameters<typeof m.fileWithReview>) => { fileWithReview(...a); return m.fileWithReview(...a) } }
})
vi.mock('@/lib/forms/use-native-draft', () => ({ useNativeDraft: () => ({ restoredAt: null, discard: vi.fn(), clear: () => {}, flush: vi.fn() }) }))
vi.mock('@/lib/forms/draft-storage', () => ({ draftKey: (...a: string[]) => a.join(':'), readDraft: () => null, writeDraft: () => true, removeDraft: () => {}, readDraftData: () => null }))

import { ERRORED_PHOTO, photoError } from '@/__tests__/helpers/errored-photo-uploader'
import GuardUirNewForm from '../GuardUirNewForm'

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const submitBtn = () => document.querySelector('button[type="submit"]') as HTMLButtonElement

beforeEach(() => {
  vi.clearAllMocks()
  photoError.kind = 'network'
  isOnline.mockReturnValue(true)
  submitGuardUIR.mockResolvedValue({})
})

describe('GuardUirNewForm — a photo that errored', () => {
  it('leaves Submit enabled', async () => {
    render(<GuardUirNewForm detachments={[]} defaultDetachmentId={null} userId="u1" />)
    await flush()
    expect(submitBtn()).not.toBeDisabled()
  })

  it('offline: submit queues the report with the photo Blob in pendingPhotos', async () => {
    isOnline.mockReturnValue(false)
    render(<GuardUirNewForm detachments={[]} defaultDetachmentId={null} userId="u1" />)
    await flush()
    fireEvent.submit(document.querySelector('form')!)
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    const item = (enqueue.mock.calls[0] as unknown as [{ pendingPhotos: Array<{ blob: File; field: string }> }])[0]
    expect(item.pendingPhotos).toHaveLength(1)
    expect(item.pendingPhotos[0].blob).toBe(ERRORED_PHOTO)
    expect(submitGuardUIR).not.toHaveBeenCalled()
  })

  // R1-F2: a failed photo is answered BEFORE the AI wording review, so no check is spent and the guard is not held.
  it('online: a failed photo is blocked before the AI wording review starts', async () => {
    render(<GuardUirNewForm detachments={[]} defaultDetachmentId={null} userId="u1" />)
    await flush()
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText('Finish or remove the photo first, then submit.')).toBeInTheDocument()
    expect(fileWithReview).not.toHaveBeenCalled()
  })
  it('online: submit is blocked with the photo message and never calls the action', async () => {
    render(<GuardUirNewForm detachments={[]} defaultDetachmentId={null} userId="u1" />)
    await flush()
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText('Finish or remove the photo first, then submit.')).toBeInTheDocument()
    expect(submitGuardUIR).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })
  // An error a retry will not fix (here: too large) must never ride the queue, online or offline: replay would fail the whole report.
  it.each([['online', true], ['offline', false]])('%s, an unsendable photo error: Submit is disabled and nothing is queued or sent', async (_l, onLine) => {
    photoError.kind = 'unsendable'
    isOnline.mockReturnValue(onLine)
    render(<GuardUirNewForm detachments={[]} defaultDetachmentId={null} userId="u1" />); await flush()
    expect(submitBtn()).toBeDisabled()
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText(/Finish or remove the photo first|Your photo is still uploading or failed/)).toBeInTheDocument()
    expect(enqueue).not.toHaveBeenCalled()
    expect(submitGuardUIR).not.toHaveBeenCalled()
  })
})
