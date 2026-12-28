import { startTransition } from 'react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, configure, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import type { ExamIntro, ExamDrawResult } from '@/types/training'

configure({ asyncUtilTimeout: 5000 })

// A rejected server action (dropped connection) inside ExamFlow's transitions. Failure caught: submitExamAttempt
// rejecting left submittedRef latched (Submit and the countdown's auto-submit dead for the rest of the attempt) and
// the rejection escaped to the error boundary, losing the guard's answers. Rejections show fixed retry text and a
// breadcrumb, never the raw error.
const h = vi.hoisted(() => ({
  refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn(),
  startExamAttempt: vi.fn(), submitExamAttempt: vi.fn(), getExamReview: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: h.push }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({
  startExamAttempt: h.startExamAttempt, submitExamAttempt: h.submitExamAttempt, getExamReview: h.getExamReview,
}))
vi.mock('../../../ModuleNav', () => ({ ModuleNav: () => null }))

import { ExamFlow } from '../ExamFlow'

const RAW = 'network-drop-xyz'
const SUBMIT_MSG = 'Submitting your exam failed — check your connection and try again. It may already be submitted.'
const START_MSG = 'Starting the exam failed — check your connection and try again.'

const intro = {
  moduleId: 'm1', moduleTitle: 'Fire Safety', examId: 'e1', passPct: 80, drawCount: 1, questionBankSize: 1,
  timeLimitSeconds: null, attemptsBeforeAlert: 3, showAnswersPolicy: 'after_pass', lessonsComplete: true,
  bestScorePct: null, passed: false, attempts: [], toc: { moduleId: 'm1', moduleTitle: 'Fire Safety', steps: [] },
} as unknown as ExamIntro
const draw: ExamDrawResult = {
  attemptId: 'a1', timeLimitSeconds: null,
  questions: [{ id: 'q1', stem: 'Where is the exit?', language: 'en', options: [{ key: 'a', text: 'Left' }, { key: 'b', text: 'Right' }] }],
}

const msg = (t: string) => waitFor(() => expect(screen.getByText(t)).toBeTruthy())
const rawAbsent = () => expect(screen.queryByText(new RegExp(RAW))).toBeNull()

beforeEach(() => {
  vi.clearAllMocks()
  stubPing() // the recovery refresh probes /api/public/ping first
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ExamFlow rejected actions', () => {
  it('a rejected submit shows the retry text and Submit can be pressed again', async () => {
    h.startExamAttempt.mockResolvedValue({ ok: true, data: draw })
    h.submitExamAttempt
      .mockRejectedValueOnce(new Error(RAW))
      .mockResolvedValueOnce({ ok: true, data: { scorePct: 100, passed: true, total: 1, correct: 1, attemptNumber: 1, showAnswersPolicy: 'after_pass' } })
    render(<ExamFlow intro={intro} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
    fireEvent.click(await screen.findByLabelText('Left'))
    fireEvent.click(screen.getByRole('button', { name: 'Submit exam' }))

    await msg(SUBMIT_MSG)
    rawAbsent()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'training:exam-submit')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))

    const again = await screen.findByRole('button', { name: 'Submit exam' })
    await waitFor(() => expect(again).toBeEnabled())
    fireEvent.click(again)
    await waitFor(() => expect(h.submitExamAttempt).toHaveBeenCalledTimes(2))
  })

  // Failure caught: the retry succeeded but the result screen still showed "Submitting your exam failed" beside the score.
  it('a successful retry clears the earlier submit failure from the result screen', async () => {
    h.startExamAttempt.mockResolvedValue({ ok: true, data: draw })
    h.submitExamAttempt
      .mockRejectedValueOnce(new Error(RAW))
      .mockResolvedValueOnce({ ok: true, data: { scorePct: 100, passed: true, total: 1, correct: 1, attemptNumber: 1, showAnswersPolicy: 'after_pass' } })
    render(<ExamFlow intro={intro} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
    fireEvent.click(await screen.findByLabelText('Left'))
    fireEvent.click(screen.getByRole('button', { name: 'Submit exam' }))
    await msg(SUBMIT_MSG)
    const again = await screen.findByRole('button', { name: 'Submit exam' })
    await waitFor(() => expect(again).toBeEnabled())
    fireEvent.click(again)
    await msg('Passed!')
    expect(screen.queryByText(SUBMIT_MSG)).toBeNull()
  })

  // Failure caught: at 0:00 on a middle question a rejected auto-submit left only "Next" (no retry), and editing an answer
  // rebuilt doSubmit and auto-submitted the post-expiry edit.
  it('at 0:00 on a middle question the retry button shows and the answers are locked', async () => {
    const two: ExamDrawResult = {
      attemptId: 'a1', timeLimitSeconds: 0,
      questions: [
        draw.questions[0],
        { id: 'q2', stem: 'Where is the alarm?', language: 'en', options: [{ key: 'a', text: 'Hall' }, { key: 'b', text: 'Roof' }] },
      ],
    }
    h.startExamAttempt.mockResolvedValue({ ok: true, data: two })
    h.submitExamAttempt.mockRejectedValueOnce(new Error(RAW))
    render(<ExamFlow intro={intro} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
    await msg(SUBMIT_MSG)
    expect(screen.getByText('Where is the exit?')).toBeTruthy() // still on question 1 of 2
    const retry = await screen.findByRole('button', { name: 'Submit exam' })
    await waitFor(() => expect(retry).toBeEnabled())
    expect(screen.getByLabelText('Left')).toBeDisabled()
    expect(screen.getByLabelText('Right')).toBeDisabled()
  })

  // Failure caught: the submit committed but its response was lost; the refreshed intro lists the attempt, yet the guard
  // stayed in the running phase and every retry answered "already submitted".
  it('a rejected submit whose attempt appears in the refreshed attempts leaves the running phase', async () => {
    h.startExamAttempt.mockResolvedValue({ ok: true, data: draw })
    h.submitExamAttempt.mockRejectedValueOnce(new Error(RAW))
    const { rerender } = render(<ExamFlow intro={intro} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
    fireEvent.click(await screen.findByLabelText('Left'))
    fireEvent.click(screen.getByRole('button', { name: 'Submit exam' }))
    await msg(SUBMIT_MSG)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))

    const refreshed = { ...intro, attempts: [{ id: 'a1', scorePct: 100, passed: true, submittedAt: '2026-12-07T00:00:00Z' }] } as unknown as ExamIntro
    rerender(<ExamFlow intro={refreshed} />)
    await waitFor(() => expect(screen.queryByText('Where is the exit?')).toBeNull())
    expect(screen.queryByText(SUBMIT_MSG)).toBeNull()
    expect(screen.getByText('Your attempts')).toBeTruthy()
  })

  it('a rejected start shows the retry text and the guard can start again', async () => {
    h.startExamAttempt.mockRejectedValueOnce(new Error(RAW)).mockResolvedValueOnce({ ok: true, data: draw })
    render(<ExamFlow intro={intro} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))

    await msg(START_MSG)
    rawAbsent()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'training:exam-start')

    const btn = await screen.findByRole('button', { name: 'Start exam' })
    await waitFor(() => expect(btn).toBeEnabled())
    fireEvent.click(btn)
    expect(await screen.findByText('Where is the exit?')).toBeTruthy()
  })
})

const two: ExamDrawResult = {
  attemptId: 'a1', timeLimitSeconds: null,
  questions: [
    draw.questions[0],
    { id: 'q2', stem: 'Where is the alarm?', language: 'en', options: [{ key: 'a', text: 'Hall' }, { key: 'b', text: 'Roof' }] },
  ],
}
const PASSED = { scorePct: 100, passed: true, total: 2, correct: 2, attemptNumber: 1, showAnswersPolicy: 'after_pass' }

// The result screen renders while the submit transition is still pending, so "Try again" can be on screen but disabled,
// and a click on a disabled button does nothing: wait for the button to exist and be enabled before clicking.
async function clickTryAgain() {
  const btn = await screen.findByRole('button', { name: 'Try again' })
  await waitFor(() => expect(btn).toBeEnabled())
  fireEvent.click(btn)
}

describe('ExamFlow unanswered check and failed result', () => {
  // Failure caught: Submit on the last question sent blank answers with no warning, so a guard lost a pass to a skipped
  // question; or the dialog's "Submit anyway" never submitted.
  it('Submit with a blank question asks first and only "Submit anyway" submits', async () => {
    h.startExamAttempt.mockResolvedValue({ ok: true, data: two })
    h.submitExamAttempt.mockResolvedValue({ ok: true, data: PASSED })
    render(<ExamFlow intro={intro} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
    fireEvent.click(await screen.findByLabelText('Left')) // question 1 answered, question 2 left blank
    fireEvent.click(screen.getByRole('button', { name: 'Question 2, not answered' })) // jump to the last question
    fireEvent.click(await screen.findByRole('button', { name: 'Submit exam' }))

    // The dialog is lazy: a "Loading…" shell shows first, so wait for its real content.
    expect(await screen.findByText('Submit with unanswered questions?')).toBeTruthy()
    expect((await screen.findByRole('alertdialog')).textContent).toContain('1 question is not answered (question 2)')
    expect(h.submitExamAttempt).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByRole('button', { name: 'Submit anyway' }))
    await waitFor(() => expect(h.submitExamAttempt).toHaveBeenCalledTimes(1))
    await msg('Passed!')
  })

  // Failure caught: the countdown's auto-submit at 0:00 sat behind the confirm dialog, so a timed-out exam never submitted.
  it('the time-up auto-submit with a blank question submits with no dialog', async () => {
    h.startExamAttempt.mockResolvedValue({ ok: true, data: { ...two, timeLimitSeconds: 0 } })
    h.submitExamAttempt.mockResolvedValue({ ok: true, data: PASSED })
    render(<ExamFlow intro={intro} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
    await waitFor(() => expect(h.submitExamAttempt).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await msg('Passed!')
  })

  // Failure caught: a not-passed result told the guard to "try again" but offered only "Back to training" (a dead end).
  it('a not-passed result offers Try again (starts a new attempt) and Review lessons (first lesson)', async () => {
    const withLessons = {
      ...intro,
      toc: {
        moduleId: 'm1', moduleTitle: 'Fire Safety',
        steps: [
          { key: 'l1', title: 'Exits', type: 'guide', href: '/dashboard/training/lesson/l1', state: 'done' },
          { key: 'exam', title: 'Module exam', type: 'exam', href: '/dashboard/training/exam/m1', state: 'current' },
        ],
      },
    } as unknown as ExamIntro
    h.startExamAttempt.mockResolvedValue({ ok: true, data: draw })
    h.submitExamAttempt.mockResolvedValue({ ok: true, data: { scorePct: 0, passed: false, total: 1, correct: 0, attemptNumber: 1, showAnswersPolicy: 'after_pass' } })
    render(<ExamFlow intro={withLessons} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
    fireEvent.click(await screen.findByLabelText('Left'))
    fireEvent.click(screen.getByRole('button', { name: 'Submit exam' }))
    await msg('Almost there')

    expect(screen.getByRole('link', { name: 'Review lessons' }).getAttribute('href')).toBe('/dashboard/training/lesson/l1')
    await clickTryAgain()
    await waitFor(() => expect(h.startExamAttempt).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Where is the exit?')).toBeTruthy()
  })

  // Failure caught: the countdown hit 0:00 while the unanswered-questions dialog was open; the dialog stayed "open" in state,
  // so Try again on the not-passed result reopened it on the fresh attempt and the guard could submit a blank exam.
  it('a confirm left open when time ran out does not reopen on the Try again attempt', async () => {
    h.startExamAttempt
      .mockResolvedValueOnce({ ok: true, data: { ...two, timeLimitSeconds: 2 } })
      .mockResolvedValueOnce({ ok: true, data: two })
    h.submitExamAttempt.mockResolvedValue({ ok: true, data: { scorePct: 0, passed: false, total: 2, correct: 0, attemptNumber: 1, showAnswersPolicy: 'after_pass' } })
    render(<ExamFlow intro={intro} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Question 2, not answered' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Submit exam' }))
    expect(await screen.findByRole('alertdialog')).toBeTruthy()

    await msg('Almost there') // the countdown reaches 0:00 and submits on its own
    // #261, #444: wait for the button, not just the result text. The result renders while the submit transition is still
    // pending, so the button is disabled for a moment (and until #444 was also named "Starting…", which a bare getByRole missed).
    await clickTryAgain()
    expect(await screen.findByText('Where is the exit?')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  // Failure caught (#444): the result screen's button read "Starting…" right after Submit, although nobody had clicked it
  // (on the first result, and again on a retake's result after an earlier Try again click).
  it('"Try again" does not read "Starting…" on a new result before anyone clicks it', async () => {
    h.startExamAttempt.mockResolvedValue({ ok: true, data: draw })
    h.submitExamAttempt.mockResolvedValue({ ok: true, data: { scorePct: 0, passed: false, total: 1, correct: 0, attemptNumber: 1, showAnswersPolicy: 'after_pass' } })
    let release = () => {}
    // Submits with another async transition still running. React keeps every transition pending until all of them
    // finish, so the result screen stays in the state that otherwise lasts only a moment.
    const submitAndCheckLabel = async () => {
      fireEvent.click(await screen.findByLabelText('Left'))
      startTransition(() => new Promise<void>((done) => { release = done }))
      fireEvent.click(screen.getByRole('button', { name: 'Submit exam' }))
      await msg('Almost there')
      expect(screen.queryByText('Starting…')).toBeNull()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled() // still pending: the check above means something
      release()
    }
    try {
      render(<ExamFlow intro={intro} />)
      fireEvent.click(screen.getByRole('button', { name: 'Start exam' }))
      await submitAndCheckLabel()
      await clickTryAgain()
      await submitAndCheckLabel()
    } finally {
      release() // a held transition would leave every later test pending
    }
  })
})
