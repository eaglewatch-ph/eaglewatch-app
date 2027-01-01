import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

// #2080: a photo that failed for a reason a retry will not fix (too large, wrong type, ...) cannot ride the offline queue, so
// Submit is disabled for it. A transient (network) error leaves Submit enabled, as before.
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({ deleteGuardSoundoff: vi.fn() }))
const action = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
const isOnline = vi.hoisted(() => vi.fn(() => true))
const enqueue = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline, useOnlineStatus: () => isOnline() }))
vi.mock('@/lib/offline/queue', () => ({ enqueue, noteSaveSucceeded: vi.fn() }))
vi.mock('@/lib/offline/queued-toast', () => ({ showQueuedToast: vi.fn() }))
vi.mock('@/lib/offline/identity', () => ({ getAdmittedIdentity: vi.fn().mockResolvedValue(null), readPrescribedMap: () => null }))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }) }))
vi.mock('@/lib/forms/use-controlled-draft', () => ({ useControlledDraft: () => ({ restored: null, restoredAt: null, clear: vi.fn(), flush: vi.fn() }) }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', async () => await import('@/__tests__/helpers/errored-photo-uploader'))
vi.mock('@/components/reports/DetachmentPicker', () => ({
  default: ({ name, selectedId, onChange }: { name: string; selectedId: string; onChange: (id: string) => void }) => (
    <input aria-label="Detachment" name={name} value={selectedId} onChange={(e) => onChange(e.target.value)} />
  ),
}))

import { photoError, ERRORED_PHOTO } from '@/__tests__/helpers/errored-photo-uploader'
import NewGuardSoundoffForm from '../NewGuardSoundoffForm'

vi.setConfig({ testTimeout: 15_000 })
const submitBtn = () => screen.getByRole('button', { name: /Submit|Submitting…|Finishing/ })

async function renderOnDuty() {
  render(
    <NewGuardSoundoffForm
      action={action} openStartTime={null} staleStartLabel={null} detachments={[]} defaultDetachmentId="d1"
      userId="u1" nowMs={Date.parse('2026-10-06T04:00:00Z')}
    />,
  )
  fireEvent.click(screen.getByLabelText('Start of Duty'))
}

beforeEach(() => { localStorage.clear(); photoError.kind = 'network'; isOnline.mockReturnValue(true) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('NewGuardSoundoffForm — a photo that errored', () => {
  it('a transient (network) error leaves Submit enabled', async () => {
    await renderOnDuty()
    await waitFor(() => expect(submitBtn()).not.toBeDisabled())
  })

  it('an unsendable error (too large) disables Submit', async () => {
    photoError.kind = 'unsendable'
    await renderOnDuty()
    await waitFor(() => expect(submitBtn()).toBeDisabled())
  })

  // R1-F1: Day-Off carries no photo (the uploader unmounts), so a stale unsendable photo state must not block it.
  it('Start with an unsendable photo, then switch to Day-Off: Submit is enabled and an offline submit queues', async () => {
    photoError.kind = 'unsendable'
    await renderOnDuty()
    await waitFor(() => expect(submitBtn()).toBeDisabled())
    fireEvent.click(screen.getByLabelText('Day-Off'))
    await waitFor(() => expect(submitBtn()).not.toBeDisabled())
    isOnline.mockReturnValue(false)
    fireEvent.submit(document.querySelector('form')!)
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    const item = (enqueue.mock.calls[0] as unknown as [{ pendingPhotos: unknown[] }])[0]
    expect(item.pendingPhotos).toEqual([])
  })
  // Day-Off carries no photo (the uploader unmounts), so a photo still uploading when the guard switches to Day-Off must not block it.
  it('Start with a photo still uploading, then switch to Day-Off: Submit is enabled', async () => {
    photoError.kind = 'pending'
    await renderOnDuty()
    await waitFor(() => expect(submitBtn()).toBeDisabled())
    fireEvent.click(screen.getByLabelText('Day-Off'))
    await waitFor(() => expect(submitBtn()).not.toBeDisabled())
  })
})

// #2186: with NO signal an on-duty sound-off may be filed with a photo that has no finished upload yet, for a connection reason; it rides
// the offline queue as a Blob and uploads on reconnect. Where the submit GOES is asserted (the queue vs the online action), not just Submit's state.
describe('NewGuardSoundoffForm — on-duty submit with a photo that has not uploaded (#2186)', () => {
  const submitForm = () => fireEvent.submit(document.querySelector('form')!)
  const queuedItem = () => (enqueue.mock.calls[0] as unknown as [{ formId: string; doneUrls: unknown[]; pendingPhotos: Array<{ field: string; blob: unknown; name: string }> }])[0]

  it('offline + a transient (network) error: the report is queued with the photo Blob', async () => {
    isOnline.mockReturnValue(false)   // before render: Submit's state reads the online status at render
    await renderOnDuty()
    await waitFor(() => expect(submitBtn()).not.toBeDisabled())
    submitForm()
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    const item = queuedItem()
    expect(item.formId).toBe('guard-soundoff')
    expect(item.doneUrls).toEqual([])
    expect(item.pendingPhotos).toHaveLength(1)
    expect(item.pendingPhotos[0]).toMatchObject({ field: 'photo_url', name: 'broken.jpg' })
    expect(item.pendingPhotos[0].blob).toBe(ERRORED_PHOTO)
    expect(action).not.toHaveBeenCalled()
  })

  it('offline + a photo still uploading: Submit is enabled and the report is queued with the photo Blob', async () => {
    photoError.kind = 'uploading'
    isOnline.mockReturnValue(false)   // before render: Submit's state reads the online status at render
    await renderOnDuty()
    await waitFor(() => expect(submitBtn()).not.toBeDisabled())
    submitForm()
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(queuedItem().pendingPhotos[0].blob).toBe(ERRORED_PHOTO)
    expect(action).not.toHaveBeenCalled()
  })

  it('offline + a photo still compressing: nothing is queued (its File is the uncompressed original)', async () => {
    photoError.kind = 'compressing'
    isOnline.mockReturnValue(false)   // before render: Submit's state reads the online status at render
    await renderOnDuty()
    submitForm()
    await screen.findByText(/still uploading/)
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })

  // R1-B1: PhotoInput's compression of a replacement pick has NO item yet, so the errored photo A alone would otherwise ride the queue and B be dropped.
  it('offline + an errored photo A and a replacement photo B still compressing (no item yet): nothing is queued', async () => {
    photoError.kind = 'replacing'
    isOnline.mockReturnValue(false)   // before render: Submit's state reads the online status at render
    await renderOnDuty()
    submitForm()
    await screen.findByText(/still uploading/)
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })

  it('offline + a photo the queue could not send (too large): blocked with the message, nothing queued', async () => {
    photoError.kind = 'unsendable'
    isOnline.mockReturnValue(false)   // before render: Submit's state reads the online status at render
    await renderOnDuty()
    submitForm()
    await screen.findByText(/A photo on duty is required/)
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })

  it('offline + no photo picked at all: blocked with the message, nothing queued', async () => {
    photoError.kind = 'none'
    isOnline.mockReturnValue(false)   // before render: Submit's state reads the online status at render
    await renderOnDuty()
    submitForm()
    await screen.findByText(/A photo on duty is required/)
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })

  it('online + a transient (network) error: blocked as before, neither queued nor sent', async () => {
    await renderOnDuty()
    submitForm()
    await screen.findByText(/A photo on duty is required/)
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })

  it('online + a photo still uploading: blocked as before, neither queued nor sent', async () => {
    photoError.kind = 'uploading'
    await renderOnDuty()
    await waitFor(() => expect(submitBtn()).toBeDisabled())
    submitForm()
    await screen.findByText(/still uploading/)
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })
})
