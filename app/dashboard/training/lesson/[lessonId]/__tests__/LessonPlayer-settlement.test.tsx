import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, configure, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT, OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import type { GuardLessonView, TrainingLesson } from '@/types/training'

// Full-suite load can starve a 1s default wait; the awaited states are deterministic.
configure({ asyncUtilTimeout: 5000 })

// Rule S for LessonPlayer. Both writes are PUSH-ONLY: the actions revalidate on success, so
// success → router.push(nextHref) ×1 and refresh ×0 (the push is the only router call). complete (not W): returned failure → neither.
// sign (W: the signature may be saved even though the progress write failed): returned
// failure → refresh ×1, no push, server error shown. A REJECTED call → breadcrumb + message +
// refresh ×1 and never a push.
const h = vi.hoisted(() => ({
  refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn(),
  markLessonComplete: vi.fn(), signAcknowledgement: vi.fn(), getLessonMediaUrl: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: h.push }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../../actions', () => ({
  markLessonComplete: h.markLessonComplete, signAcknowledgement: h.signAcknowledgement,
  getLessonMediaUrl: h.getLessonMediaUrl,
}))

import { LessonPlayer } from '../LessonPlayer'

const RAW = 'network-drop-xyz'
const NEXT = '/dashboard/training/lesson/l2'
const COMPLETE_MSG = 'Saving your progress failed — check your connection and try again. It may already be saved.'
const SIGN_MSG = 'Signing failed — check your connection and try again. Your signature may already be saved.'

const lesson = (over: Partial<TrainingLesson>): TrainingLesson => ({
  id: 'l1', module_id: 'm1', position: 1, type: 'guide', is_primary_modality: true, title: 'Fire basics',
  video_url: null, audio_path: null, guide_markdown: 'Read this.', ack_text: null,
  ack_requires_signature: false, est_minutes: 5, language: 'en',
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...over,
})
const view = (l: TrainingLesson): GuardLessonView => ({
  lesson: l, moduleId: 'm1', moduleTitle: 'Fire Safety', moduleVersion: 1,
  completed: false, acknowledged: false, nextHref: NEXT,
  toc: { moduleId: 'm1', moduleTitle: 'Fire Safety', steps: [] }, preview: false,
})

const msg = (t: string | RegExp) => waitFor(() => expect(screen.getByText(t)).toBeTruthy())
const rawAbsent = () => expect(screen.queryByText(new RegExp(RAW))).toBeNull()
const crumb = (label: string) => expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', `training:${label}`)

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('LessonPlayer.complete (push-only)', () => {
  const open = () => { render(<LessonPlayer view={view(lesson({}))} />); fireEvent.click(screen.getByRole('button', { name: 'Mark complete' })) }
  const called = () => waitFor(() => expect(h.markLessonComplete).toHaveBeenCalledWith('l1'))
  const settled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Mark complete' })).toBeEnabled())

  it('ok → push(nextHref) ×1, refresh ×0', async () => {
    h.markLessonComplete.mockResolvedValue({ ok: true })
    open(); await called(); await settled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith(NEXT)
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('returned failure → error shown, push ×0, refresh ×0', async () => {
    h.markLessonComplete.mockResolvedValue({ ok: false, error: 'Not enrolled' })
    open(); await called()
    await msg('Not enrolled'); await settled()
    expect(h.push).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1, push ×0', async () => {
    h.markLessonComplete.mockRejectedValue(new Error(RAW))
    open(); await called()
    await msg(COMPLETE_MSG); await settled()
    rawAbsent(); crumb('lesson-complete')
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
  })
})

describe('LessonPlayer.sign (push-only, W)', () => {
  const ack = lesson({ id: 'l1', type: 'acknowledgement', ack_text: 'I agree.', ack_requires_signature: true, guide_markdown: null })
  const open = () => {
    render(<LessonPlayer view={view(ack)} />)
    fireEvent.change(screen.getByLabelText('Type your full name to sign'), { target: { value: 'Juan Dela Cruz' } })
    fireEvent.click(screen.getByRole('button', { name: 'I acknowledge' }))
  }
  const called = () => waitFor(() => expect(h.signAcknowledgement).toHaveBeenCalledWith('l1', 'Juan Dela Cruz'))
  const settled = () => waitFor(() => expect(screen.getByRole('button', { name: 'I acknowledge' })).toBeEnabled())

  it('ok → push(nextHref) ×1, refresh ×0', async () => {
    h.signAcknowledgement.mockResolvedValue({ ok: true })
    open(); await called(); await settled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith(NEXT)
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('returned failure → server error shown, refresh ×1, push ×0', async () => {
    h.signAcknowledgement.mockResolvedValue({ ok: false, error: 'Progress write failed' })
    open(); await called()
    await msg('Progress write failed'); await settled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1, push ×0', async () => {
    h.signAcknowledgement.mockRejectedValue(new Error(RAW))
    open(); await called()
    await msg(SIGN_MSG); await settled()
    rawAbsent(); crumb('lesson-sign')
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
  })
})

// An acknowledgement saved without its progress row (acknowledged: true, completed: false) must
// stay retryable; only acknowledged AND completed is the finished state.
describe('LessonPlayer.sign (acknowledged without progress is retryable)', () => {
  const ack = lesson({ id: 'l1', type: 'acknowledgement', ack_text: 'I agree.', ack_requires_signature: true, guide_markdown: null })
  const withState = (acknowledged: boolean, completed: boolean): GuardLessonView => ({ ...view(ack), acknowledged, completed })

  it('returned failure → refreshed view (acknowledged, not completed) keeps a retry button; retry ok → push ×1', async () => {
    h.signAcknowledgement.mockResolvedValueOnce({ ok: false, error: 'Progress write failed' })
    const { rerender } = render(<LessonPlayer view={view(ack)} />)
    fireEvent.change(screen.getByLabelText('Type your full name to sign'), { target: { value: 'Juan Dela Cruz' } })
    fireEvent.click(screen.getByRole('button', { name: 'I acknowledge' }))
    await waitFor(() => expect(h.signAcknowledgement).toHaveBeenCalledTimes(1))
    await msg('Progress write failed')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    expect(h.push).not.toHaveBeenCalled()

    // The server re-render the refresh brings in.
    rerender(<LessonPlayer view={withState(true, false)} />)
    const retry = await screen.findByRole('button', { name: 'Finish acknowledging' })
    await waitFor(() => expect(retry).toBeEnabled())

    h.signAcknowledgement.mockResolvedValueOnce({ ok: true })
    fireEvent.click(retry)
    await waitFor(() => expect(h.signAcknowledgement).toHaveBeenCalledTimes(2))
    expect(h.signAcknowledgement).toHaveBeenLastCalledWith('l1', 'Juan Dela Cruz')
    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(1))
    expect(h.push).toHaveBeenCalledWith(NEXT)
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('acknowledged AND completed → disabled "Acknowledged"', () => {
    render(<LessonPlayer view={withState(true, true)} />)
    expect(screen.getByRole('button', { name: 'Acknowledged' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Finish acknowledging' })).toBeNull()
  })
})

// A read-only load (nothing is written): a rejected call shows the neutral message through the
// existing error line, adds a breadcrumb, never refreshes and never pushes.
describe('LessonPlayer.loadMedia (read-only)', () => {
  const LOAD_MSG = 'Load failed — check your connection and try again.'
  const openAudio = () => {
    render(<LessonPlayer view={view(lesson({ type: 'audio', audio_path: 'm1/l1.mp3', guide_markdown: null }))} />)
    fireEvent.click(screen.getByRole('button', { name: 'Load audio' }))
  }
  const called = () => waitFor(() => expect(h.getLessonMediaUrl).toHaveBeenCalledWith('l1'))
  const settled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Load audio' })).toBeEnabled())

  it('rejects → message, breadcrumb, button re-enabled, refresh ×0, push ×0', async () => {
    h.getLessonMediaUrl.mockRejectedValue(new Error(RAW))
    openAudio(); await called()
    await msg(LOAD_MSG); await settled()
    rawAbsent(); crumb('lesson-media')
    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.push).not.toHaveBeenCalled()
  })

  it('returned failure → server error shown, no breadcrumb', async () => {
    h.getLessonMediaUrl.mockResolvedValue({ ok: false, error: 'No audio' })
    openAudio(); await called()
    await msg('No audio'); await settled()
    expect(h.breadcrumb).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('ok → player shown, no error', async () => {
    h.getLessonMediaUrl.mockResolvedValue({ ok: true, data: { url: 'https://example.test/a.mp3' } })
    openAudio(); await called()
    await waitFor(() => expect(document.querySelector('audio')).not.toBeNull())
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })
})

// The recovery refresh goes through useSafeRefresh: with the server unreachable a rejected write must not refresh (Next 16.4.3
// would hard-reload the page and drop the typed signature); it shows the connection toast and keeps the failure text.
describe('LessonPlayer recovery refresh with the server unreachable', () => {
  const connectionToast = (text: string) =>
    waitFor(() => expect(toast.error).toHaveBeenCalledWith(text, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))

  it('complete rejects → no refresh, the connection toast, the failure text stays, push ×0', async () => {
    ping.setReachable(false)
    h.markLessonComplete.mockRejectedValue(new Error(RAW))
    render(<LessonPlayer view={view(lesson({}))} />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark complete' }))
    await msg(COMPLETE_MSG)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark complete' })).toBeEnabled())
    await connectionToast(OFFLINE_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.push).not.toHaveBeenCalled()
    expect(screen.getByText(COMPLETE_MSG)).toBeTruthy()
  })

  it('sign rejects → no refresh, the unsaved-edits toast, the typed signature stays', async () => {
    ping.setReachable(false)
    h.signAcknowledgement.mockRejectedValue(new Error(RAW))
    const ack = lesson({ id: 'l1', type: 'acknowledgement', ack_text: 'I agree.', ack_requires_signature: true, guide_markdown: null })
    render(<LessonPlayer view={view(ack)} />)
    fireEvent.change(screen.getByLabelText('Type your full name to sign'), { target: { value: 'Juan Dela Cruz' } })
    fireEvent.click(screen.getByRole('button', { name: 'I acknowledge' }))
    await msg(SIGN_MSG)
    await waitFor(() => expect(screen.getByRole('button', { name: 'I acknowledge' })).toBeEnabled())
    await connectionToast(UNSAVED_EDITS_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Type your full name to sign')).toHaveValue('Juan Dela Cruz')
  })

  it('a returned complete error after an unreachable rejection still re-reads (the earlier save may have landed)', async () => {
    ping.setReachable(false)
    h.markLessonComplete.mockRejectedValueOnce(new Error(RAW))
    render(<LessonPlayer view={view(lesson({}))} />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark complete' }))
    await msg(COMPLETE_MSG)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark complete' })).toBeEnabled())
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.markLessonComplete.mockResolvedValueOnce({ ok: false, error: 'Not enrolled' })
    fireEvent.click(screen.getByRole('button', { name: 'Mark complete' }))
    await msg('Not enrolled')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
})
