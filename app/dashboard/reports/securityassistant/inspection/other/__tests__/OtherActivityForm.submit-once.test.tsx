// OtherActivityForm: the same activity was filed 2-5 times in a row (identical rows seconds
// apart, each with its own client_submission_id). The success path is a server-action
// redirect caught client-side and followed with router.push — a SOFT navigation. The busy
// flag was reset in `finally` as soon as that push was dispatched, so for the whole time
// the next page was loading the Submit button was live again, and each extra tap minted a
// new client_submission_id. After a success the form must stay locked until the page
// unmounts; after a failure it must unlock.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

const submitSAOtherActivity = vi.fn()
vi.mock('../actions', () => ({
  submitSAOtherActivity: (...a: unknown[]) => submitSAOtherActivity(...a),
}))
const push = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
// Run the form's own online submit directly (no offline queue / IndexedDB).
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({
  submitWithOfflineFallback: async (opts: { online: () => Promise<void> }) => { await opts.online(); return { queued: false } },
}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => true, useOnlineStatus: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({
  useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }),
}))
vi.mock('@/lib/forms/use-native-draft', () => ({
  useNativeDraft: () => ({ restoredAt: null, discard: vi.fn(), flush: vi.fn() }),
}))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))

import OtherActivityForm from '../new/OtherActivityForm'

const FLASH_URL = '/dashboard/reports/securityassistant/inspection/other?flash=sa_other_activity_submitted'
const redirectError = () =>
  Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/x?flash=sa_other_activity_submitted;307;' })

function renderForm() {
  const { container } = render(
    <OtherActivityForm detachments={[]} lastSubmittedAt={null} userId="u1" nowMs={Date.UTC(2026, 9, 6, 1, 0, 0)} />,
  )
  return container.querySelector('form')!
}
const submitBtn = () => screen.getByRole('button', { name: /Submit Activity|Submitting…/ })

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('OtherActivityForm — submit once', () => {
  it('after a success the button stays disabled once the redirect is handled, and a second submit does not call the action', async () => {
    submitSAOtherActivity.mockRejectedValue(redirectError())
    const form = renderForm()
    fireEvent.submit(form)
    await waitFor(() => expect(push).toHaveBeenCalledWith(FLASH_URL))
    // Let the finally block run: the old code re-enabled the button right here.
    await Promise.resolve()
    await waitFor(() => expect(submitBtn()).toBeDisabled())

    fireEvent.submit(form)
    fireEvent.submit(form)
    await Promise.resolve()
    expect(submitSAOtherActivity).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledTimes(1)
  })

  it('after a server error the button is enabled again and the form can be submitted again', async () => {
    submitSAOtherActivity.mockResolvedValueOnce({ error: 'Category is required.' })
    const form = renderForm()
    fireEvent.submit(form)
    expect(await screen.findByText('Category is required.')).toBeInTheDocument()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    expect(push).not.toHaveBeenCalled()

    submitSAOtherActivity.mockRejectedValueOnce(redirectError())
    fireEvent.submit(form)
    await waitFor(() => expect(submitSAOtherActivity).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(push).toHaveBeenCalledWith(FLASH_URL))
  })

  it('after a thrown (non-redirect) failure the button is enabled again', async () => {
    submitSAOtherActivity.mockRejectedValueOnce(new Error('boom'))
    const form = renderForm()
    fireEvent.submit(form)
    await waitFor(() => expect(submitSAOtherActivity).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    expect(push).not.toHaveBeenCalled()
  })
})
