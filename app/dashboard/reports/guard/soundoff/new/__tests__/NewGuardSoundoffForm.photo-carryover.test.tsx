// A photo from one sound-off was reused on the next (30 End->next-Start reuses in 90 days):
// the End filed online, the page came back (Back / bfcache) with the photo still attached, the
// guard flipped the type End->Start and submitted. Switching Start<->End must drop the photo and
// its :photos draft; a draft-RESTORED type must not (that is not a user switch); and after a
// successful online submit the form stays locked while the hard navigation loads.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { draftKey, writeDraft, readDraft } from '@/lib/forms/draft-storage'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({ deleteGuardSoundoff: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({
  submitWithOfflineFallback: async (opts: { online: () => Promise<void> }) => { await opts.online(); return { queued: false } },
}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => true, useOnlineStatus: () => true }))
vi.mock('@/lib/offline/identity', () => ({
  getAdmittedIdentity: vi.fn().mockResolvedValue(null),
  readPrescribedMap: () => null,
}))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({
  useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }),
}))
let restoredSnapshot: Record<string, unknown> | null = null
const clearDraftSpy = vi.fn()
vi.mock('@/lib/forms/use-controlled-draft', () => ({
  useControlledDraft: () => ({ restored: restoredSnapshot, restoredAt: null, clear: clearDraftSpy }),
}))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
// Real draft-aware uploader hook; only the picker UI is stubbed. A seeded :photos draft
// restores as a finished photo, exactly like a carried-over one.
vi.mock('@/components/reports/PhotoInput', () => ({ default: () => null }))
vi.mock('@/components/reports/DetachmentPicker', () => ({
  default: ({ name, selectedId, onChange }: { name: string; selectedId: string; onChange: (id: string) => void }) => (
    <input aria-label="Detachment" name={name} value={selectedId} onChange={(e) => onChange(e.target.value)} />
  ),
}))

import NewGuardSoundoffForm from '../NewGuardSoundoffForm'

const PHOTO_DRAFT = draftKey('guard-soundoff', 'u1') + ':photos'
const PHOTO_URL = 'https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'
// Generous waitFor budget: the suite runs in parallel under load (CI / verify).
const WAIT = { timeout: 4000 }
vi.setConfig({ testTimeout: 15_000 })
const action = vi.fn()
const assign = vi.fn()

function renderForm() {
  return render(
    <NewGuardSoundoffForm
      action={action}
      openStartTime={null}
      staleStartLabel={null}
      detachments={[]}
      defaultDetachmentId="d1"
      userId="u1"
      nowMs={Date.parse('2026-10-06T04:00:00Z')}
    />,
  )
}
const photoInput = (c: HTMLElement) => c.querySelector<HTMLInputElement>('input[name="photo_url"]')!
async function pageshow(persisted: boolean) {
  const e = new Event('pageshow') as Event & { persisted: boolean }
  Object.defineProperty(e, 'persisted', { value: persisted })
  await act(async () => { window.dispatchEvent(e) })
}
const submitBtn = () => screen.getByRole('button', { name: /Submit|Submitting…/ })

beforeEach(() => {
  localStorage.clear()
  restoredSnapshot = null
  writeDraft(PHOTO_DRAFT, { urls: [PHOTO_URL] }, Date.now())
  vi.stubGlobal('location', { ...window.location, assign })
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('NewGuardSoundoffForm — photo carry-over', () => {
  it.each([
    ['End of Duty', 'Start of Duty'],
    ['Start of Duty', 'End of Duty'],
  ])('switching %s -> %s clears the photo and its draft', async (from, to) => {
    const { container } = renderForm()
    fireEvent.click(screen.getByLabelText(from))
    await waitFor(() => expect(photoInput(container).value).toBe(PHOTO_URL), WAIT)

    fireEvent.click(screen.getByLabelText(to))
    await waitFor(() => expect(photoInput(container).value).toBe(''), WAIT)
    expect(readDraft(PHOTO_DRAFT)).toBeNull()
  })

  it('a draft-restored type does not clear the restored photo', async () => {
    restoredSnapshot = { type: 'end', start_id: '' } // a real End draft always carries its Start id ('' when none was open)
    const { container } = renderForm()
    await waitFor(() => expect(screen.getByLabelText('End of Duty')).toBeChecked())
    await waitFor(() => expect(photoInput(container).value).toBe(PHOTO_URL), WAIT)
    expect(readDraft(PHOTO_DRAFT)).not.toBeNull()
  })

  it('after a successful online submit Submit stays disabled and a second submit does not call the action', async () => {
    action.mockResolvedValue({ ok: true })
    const { container } = renderForm()
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(photoInput(container).value).toBe(PHOTO_URL), WAIT)
    fireEvent.click(screen.getByLabelText('Day shift (DS)', { exact: false }))
    const form = container.querySelector('form')!
    fireEvent.submit(form)
    await waitFor(() => expect(assign).toHaveBeenCalled(), WAIT)
    await waitFor(() => expect(submitBtn()).toBeDisabled(), WAIT)
    fireEvent.submit(form)
    fireEvent.submit(form)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('after a failed submit Submit unlocks again', async () => {
    action.mockResolvedValue({ error: 'nope' })
    const { container } = renderForm()
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(photoInput(container).value).toBe(PHOTO_URL), WAIT)
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1), WAIT)
    await waitFor(() => expect(submitBtn()).not.toBeDisabled(), WAIT)
  })
})

describe('NewGuardSoundoffForm — bfcache restore after a filed sound-off', () => {
  async function fileEndOfDuty() {
    action.mockResolvedValue({ ok: true })
    const view = renderForm()
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(photoInput(view.container).value).toBe(PHOTO_URL), WAIT)
    fireEvent.click(screen.getByLabelText('Day shift (DS)', { exact: false }))
    fireEvent.submit(view.container.querySelector('form')!)
    await waitFor(() => expect(assign).toHaveBeenCalled(), WAIT)
    await waitFor(() => expect(submitBtn()).toBeDisabled(), WAIT)
    return view
  }

  it('a confirmed submit clears the form\'s own drafts BEFORE navigating', async () => {
    let photoDraftAtNav: unknown = 'unset'
    let clearedAtNav = -1
    assign.mockImplementation(() => { photoDraftAtNav = readDraft(PHOTO_DRAFT); clearedAtNav = clearDraftSpy.mock.calls.length })
    await fileEndOfDuty()
    expect(photoDraftAtNav).toBeNull()
    expect(clearedAtNav).toBeGreaterThan(0)
  })

  it('a persisted pageshow after a confirmed submit returns the form to a fresh state', async () => {
    const { container } = await fileEndOfDuty()
    await pageshow(true)
    await waitFor(() => expect(screen.getByLabelText('End of Duty')).not.toBeChecked(), WAIT)
    expect(screen.getByLabelText('Start of Duty')).not.toBeChecked()
    expect(screen.queryByRole('button', { name: 'Submitting…' })).toBeNull()
    expect(readDraft(PHOTO_DRAFT)).toBeNull()
    // Picking a type again: Submit is live and no photo is carried over.
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    await waitFor(() => expect(submitBtn()).not.toBeDisabled(), WAIT)
    expect(photoInput(container).value).toBe('')
  })

  it('a persisted pageshow with nothing submitted keeps the selected type and photo', async () => {
    const { container } = renderForm()
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(photoInput(container).value).toBe(PHOTO_URL), WAIT)
    // No draft in storage (blocked / expired / upload not finished): absence is not proof of a submit.
    localStorage.clear()
    await pageshow(true)
    expect(screen.getByLabelText('End of Duty')).toBeChecked()
    expect(photoInput(container).value).toBe(PHOTO_URL)
  })

  it('after a failed submit a persisted pageshow keeps the work', async () => {
    action.mockResolvedValue({ error: 'nope' })
    const { container } = renderForm()
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(photoInput(container).value).toBe(PHOTO_URL), WAIT)
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1), WAIT)
    await pageshow(true)
    expect(screen.getByLabelText('End of Duty')).toBeChecked()
    expect(photoInput(container).value).toBe(PHOTO_URL)
    expect(clearDraftSpy).not.toHaveBeenCalled()
  })
})

describe('NewGuardSoundoffForm — which duty an End belongs to', () => {
  const asked = { confirm_start: { id: 'start-9', submitted_at: '2026-10-06T00:00:00Z' }, error: 'We could not tell.' }
  const sentStart = (i: number) => (action.mock.calls[i][1] as FormData).get('expected_start_id')

  // Catches: the confirmed id dropped by the next question (micro-shift), so the two questions answer each other for ever.
  it('asks, and "Yes, file it" keeps the Start id through the short-shift question', async () => {
    action.mockResolvedValueOnce(asked)
      .mockResolvedValueOnce({ micro_shift: { id: 'start-9', submitted_at: '2026-10-06T00:00:00Z', minutes: 1 } })
      .mockResolvedValue({ ok: true })
    const { container } = renderForm()
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(photoInput(container).value).toBe(PHOTO_URL), WAIT)
    fireEvent.click(screen.getByLabelText('Day shift (DS)', { exact: false })) // "Yes" goes through requestSubmit, which validates
    fireEvent.change(container.querySelector('input[name="hours_rendered"]')!, { target: { value: '8' } })
    fireEvent.submit(container.querySelector('form')!)
    expect(await screen.findByText(/Is this its End of Duty\?/, {}, WAIT)).toHaveTextContent(/Oct 6, 2026.*8:00\s?AM/)
    expect(sentStart(0)).toBeNull()
    expect(screen.queryByText('We could not tell.')).toBeNull()
    await waitFor(() => expect(submitBtn()).not.toBeDisabled(), WAIT)
    fireEvent.click(screen.getByRole('button', { name: 'Yes, file it' }))
    fireEvent.click(await screen.findByRole('button', { name: 'End duty anyway' }, WAIT))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(3), WAIT)
    expect([sentStart(1), sentStart(2)]).toEqual(['start-9', 'start-9'])
  })
})
