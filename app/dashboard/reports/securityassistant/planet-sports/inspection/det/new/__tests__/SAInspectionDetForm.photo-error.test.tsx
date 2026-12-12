import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

// A photo that errored (e.g. offline) must NOT grey out Submit: the offline path queues the report with the photo's Blob
// (pendingPhotos), and the online path shows "Finish or remove the photo first" through the helper's `blocked` answer (#2080).
const action = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const enqueue = vi.hoisted(() => vi.fn(async () => {}))
const push = vi.hoisted(() => vi.fn())
vi.mock('../../actions', () => ({ submitSAInspectionDet: action }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline, useOnlineStatus: () => isOnline() }))
vi.mock('@/lib/offline/queue', () => ({ enqueue, noteSaveSucceeded: vi.fn() }))
vi.mock('@/lib/offline/queued-toast', () => ({ showQueuedToast: vi.fn() }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/lib/forms/use-native-draft', () => ({ useNativeDraft: () => ({ restoredAt: null, discard: vi.fn(), clear: () => {}, flush: vi.fn() }) }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => <input name="detachment_id" defaultValue="d1" readOnly /> }))
vi.mock('@/components/reports/EagerUploader', async () => await import('@/__tests__/helpers/errored-photo-uploader'))

import { ERRORED_PHOTO, photoError } from '@/__tests__/helpers/errored-photo-uploader'
import SAInspectionDetForm from '../SAInspectionDetForm'

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const renderForm = () => render(<SAInspectionDetForm detachments={[{ id: 'd1', name: 'Post A' }]} userId="u1" todayPht="2026-11-17" isAdmin={false} />)
// The visit date and times are required to file (the form refuses before any queue/action call without them).
const fillVisit = (inT = '10:00', outT = '11:30') => {
  fireEvent.change(document.querySelector('input[name="time_in"]')!, { target: { value: inT } })
  fireEvent.change(document.querySelector('input[name="time_out"]')!, { target: { value: outT } })
}
const submitBtn = () => document.querySelector('button[type="submit"]') as HTMLButtonElement

beforeEach(() => {
  vi.clearAllMocks()
  photoError.kind = 'network'
  isOnline.mockReturnValue(true)
  action.mockResolvedValue({})
})

describe('SAInspectionDetForm — a photo that errored', () => {
  it('leaves Submit enabled', async () => {
    renderForm()
    await flush()
    expect(submitBtn()).not.toBeDisabled()
  })

  it('offline: submit queues the report with the photo Blob in pendingPhotos', async () => {
    isOnline.mockReturnValue(false)
    renderForm()
    await flush()
    fillVisit()
    fireEvent.submit(document.querySelector('form')!)
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    const item = (enqueue.mock.calls[0] as unknown as [{ pendingPhotos: Array<{ blob: File }> }])[0]
    expect(item.pendingPhotos).toHaveLength(1)
    expect(item.pendingPhotos[0].blob).toBe(ERRORED_PHOTO)
    expect(action).not.toHaveBeenCalled()
  })

  it('online: submit is blocked with the photo message and never calls the action', async () => {
    renderForm()
    await flush()
    fillVisit()
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText('Finish or remove the photo first, then submit.')).toBeInTheDocument()
    expect(action).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })
  // An error a retry will not fix (here: too large) must never ride the queue, online or offline: replay would fail the whole report.
  it.each([['online', true], ['offline', false]])('%s, an unsendable photo error: Submit is disabled and nothing is queued or sent', async (_l, onLine) => {
    photoError.kind = 'unsendable'
    isOnline.mockReturnValue(onLine)
    await renderForm()
    expect(submitBtn()).toBeDisabled()
    fillVisit()
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText(/Finish or remove the photo first|Your photo is still uploading or failed/)).toBeInTheDocument()
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })
})

describe('the new det form asks for the visit date (Time Spent box removed)', () => {
  it('refuses to file without the visit times: the field message shows and nothing is queued or sent', async () => {
    renderForm()
    await flush()
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText('Please fill in all required fields in this step.')).toBeInTheDocument()
    expect(enqueue).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })
  it('refuses an empty Visit Date', async () => {
    const { container } = renderForm()
    await flush()
    fillVisit()
    fireEvent.change(container.querySelector('input[name="visit_date"]')!, { target: { value: '' } })
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText('Please fill in all required fields in this step.')).toBeInTheDocument()
    expect(action).not.toHaveBeenCalled()
  })
  it('a non-admin may not file a visit older than 7 days', async () => {
    const { container } = renderForm()
    await flush()
    fillVisit()
    fireEvent.change(container.querySelector('input[name="visit_date"]')!, { target: { value: '2026-11-09' } })
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText(/more than 7 days/)).toBeInTheDocument()
    expect(action).not.toHaveBeenCalled()
  })
  it('overnight times bump End Date to the next day and the duration line says overnight', async () => {
    const { container } = renderForm()
    await flush()
    fillVisit('23:30', '00:30')
    expect((container.querySelector('input[name="end_date"]') as HTMLInputElement).value).toBe('2026-11-18')
    expect(screen.getByTestId('visit-duration').textContent).toContain('1 h 0 min (overnight)')
  })
  it('shows a required Visit Date prefilled with todayPht, time_in / time_out inputs, no Time Spent input', () => {
    const { container } = renderForm()
    expect((container.querySelector('input[name="visit_date"]') as HTMLInputElement).value).toBe('2026-11-17')
    expect(container.querySelector('input[name="visit_date"]')?.hasAttribute('required')).toBe(true)
    expect(container.querySelector('input[name="time_in"]')).not.toBeNull()
    expect(container.querySelector('input[name="time_out"]')).not.toBeNull()
    expect(container.querySelector('input[name="time_spent_mins"]')).toBeNull()
    expect(container.querySelector('input[name="visit_fields_v"]')).not.toBeNull()
  })
})

// #2327: the success path is a caught redirect + router.push (a SOFT navigation), so `finally { setBusy(false) }` re-enabled Submit while the
// next page loaded and every extra tap minted a NEW client_submission_id the server's idempotency index could never match (identical
// inspections filed seconds apart). The id is now bound to what the server receives: an unchanged retry reuses it, an edit mints a new one
// (a server error does not prove nothing was saved, so an edited retry must never be acknowledged by an earlier row's id).
describe('SAInspectionDetForm: one filing per unchanged submission (#2327)', () => {
  const redirectError = () => Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/x;307;' })
  const sentFd = (n: number) => action.mock.calls[n][1] as FormData
  beforeEach(() => { photoError.kind = 'none'; localStorage.clear() })

  // Catches: the live double-tap (Submit re-enabled after the soft navigation, a second tap files a second row).
  it('after a success redirect the button stays disabled and further submits never reach the action', async () => {
    action.mockRejectedValue(redirectError())
    renderForm()
    await flush()
    fillVisit()
    const form = document.querySelector('form')!
    fireEvent.submit(form)
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    await flush()
    expect(submitBtn()).toBeDisabled()
    fireEvent.submit(form)
    fireEvent.submit(form)
    await flush()
    expect(action).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledTimes(1)
  })

  // Catches: a fresh crypto.randomUUID() per tap, which makes the existing idempotency index miss.
  it('a server error unlocks the form and an UNCHANGED retry sends the same client_submission_id', async () => {
    action.mockResolvedValueOnce({ error: 'Could not save right now.' })
    renderForm()
    await flush()
    fillVisit()
    const form = document.querySelector('form')!
    fireEvent.submit(form)
    expect(await screen.findByText('Could not save right now.')).toBeInTheDocument()
    await waitFor(() => expect(submitBtn()).not.toBeDisabled())
    fireEvent.submit(form)
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2))
    const first = sentFd(0).get('client_submission_id')
    expect(first).toBeTruthy()
    expect(sentFd(1).get('client_submission_id')).toBe(first)
  })

  // Catches: an edited retry acknowledged by the earlier attempt's id (a lost-response write plus a failed enqueue would show "saved"
  // for an edit that never landed).
  it('an EDITED retry sends a NEW client_submission_id and the edited value', async () => {
    action.mockResolvedValueOnce({ error: 'Could not save right now.' })
    renderForm()
    await flush()
    fillVisit()
    const form = document.querySelector('form')!
    fireEvent.submit(form)
    expect(await screen.findByText('Could not save right now.')).toBeInTheDocument()
    await waitFor(() => expect(submitBtn()).not.toBeDisabled())
    fireEvent.change(document.querySelector('textarea[name="remarks"]')!, { target: { value: 'edited after the error' } })
    fireEvent.submit(form)
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2))
    expect(sentFd(1).get('remarks')).toBe('edited after the error')
    expect(sentFd(1).get('client_submission_id')).not.toBe(sentFd(0).get('client_submission_id'))
  })
})
