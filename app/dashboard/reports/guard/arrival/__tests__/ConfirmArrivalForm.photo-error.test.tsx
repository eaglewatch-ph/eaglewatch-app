import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

// A photo that errored (e.g. offline) must NOT grey out Submit: the offline path queues the report with the photo's Blob
// (pendingPhotos), and the online path shows the "photo still uploading or failed" message through the helper's `blocked` answer (#2080).
const action = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const enqueue = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/deployment-soundoff/record', () => ({ recordDeploymentSoundoff: action }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline, useOnlineStatus: () => isOnline() }))
vi.mock('@/lib/offline/queue', () => ({ enqueue, noteSaveSucceeded: vi.fn() }))
vi.mock('@/lib/offline/queued-toast', () => ({ showQueuedToast: vi.fn() }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/components/reports/LocationCapture', () => ({
  default: () => (
    <div>
      <input name="latitude" defaultValue="14.5" readOnly />
      <input name="longitude" defaultValue="121.0" readOnly />
    </div>
  ),
}))
vi.mock('@/components/reports/EagerUploader', async () => await import('@/__tests__/helpers/errored-photo-uploader'))

import { ERRORED_PHOTO, photoError } from '@/__tests__/helpers/errored-photo-uploader'
import ConfirmArrivalForm from '../ConfirmArrivalForm'

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const renderForm = async () => {
  render(
    <ConfirmArrivalForm
      movementId="ao-1" detachmentName="Post A" shiftLabel="Day" effectiveDate="2026-09-30"
      deadlineIso="2026-09-30T00:00:00.000Z" userId="u1"
    />,
  )
  await flush()
}
const submitBtn = () => document.querySelector('button[type="submit"]') as HTMLButtonElement

beforeEach(() => {
  vi.clearAllMocks()
  photoError.kind = 'network'
  isOnline.mockReturnValue(true)
  action.mockResolvedValue({ ok: true, data: { id: 'a1' } })
})

describe('ConfirmArrivalForm — a photo that errored', () => {
  it('leaves Confirm Arrival enabled', async () => {
    await renderForm()
    expect(submitBtn()).not.toBeDisabled()
  })

  it('offline: confirming queues the arrival with the photo Blob in pendingPhotos', async () => {
    isOnline.mockReturnValue(false)
    await renderForm()
    fireEvent.submit(document.querySelector('form')!)
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    const item = (enqueue.mock.calls[0] as unknown as [{ pendingPhotos: Array<{ blob: File }> }])[0]
    expect(item.pendingPhotos).toHaveLength(1)
    expect(item.pendingPhotos[0].blob).toBe(ERRORED_PHOTO)
    expect(action).not.toHaveBeenCalled()
  })

  it('online: confirming is blocked with the photo message and never calls the action', async () => {
    await renderForm()
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText(/Your photo is still uploading or failed/)).toBeInTheDocument()
    expect(action).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })
  // An error a retry will not fix (here: too large) must never ride the queue, online or offline: replay would fail the whole report.
  it.each([['online', true], ['offline', false]])('%s, an unsendable photo error: Submit is disabled and nothing is queued or sent', async (_l, onLine) => {
    photoError.kind = 'unsendable'
    isOnline.mockReturnValue(onLine)
    await renderForm()
    expect(submitBtn()).toBeDisabled()
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText(/Finish or remove the photo first|Your photo is still uploading or failed/)).toBeInTheDocument()
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })
})
