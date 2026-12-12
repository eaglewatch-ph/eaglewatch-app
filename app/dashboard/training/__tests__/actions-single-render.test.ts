import { beforeEach, describe, expect, it, vi } from 'vitest'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

// retakeModule must not revalidatePath: RetakeButton router.refresh()es on every path where
// the retake may have landed, and a revalidate makes the action response carry a second full
// render. markLessonComplete / signAcknowledgement are push-only callers (LessonPlayer
// navigates after the await and refreshes only on a rejection or sign's returned failure), and
// on Next 16 Back/Forward stay fresh only if the action revalidated, so each revalidates the
// lesson page on its SUCCESS return only.

const FILE = 'app/dashboard/training/actions.ts'
const NO_REVALIDATE_EVER = ['ensureEnrollments', 'getLessonMediaUrl']
const KEEP = ['markLessonComplete', 'signAcknowledgement']
const DROP = ['retakeModule']

describe('portal training actions — single render per click', () => {
  const m = analyzeFile(FILE)
  it('every export is classified', () => {
    expect([...m.actions].sort()).toEqual([...DROP, ...KEEP, ...NO_REVALIDATE_EVER].sort())
  })
  for (const a of [...DROP, ...NO_REVALIDATE_EVER]) {
    it(`${a} never reaches revalidatePath`, () => expect(m.reaches(a, 'revalidatePath')).toBe(false))
  }
  for (const a of KEEP) {
    it(`${a} keeps its revalidate`, () => expect(m.reaches(a, 'revalidatePath')).toBe(true))
  }
})

const h = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  reopenModule: vi.fn(),
  lesson: null as unknown,
  writeErrors: {} as Record<string, { message: string } | null>,
}))
vi.mock('next/cache', () => ({ revalidatePath: h.revalidatePath }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) } })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: (table: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: h.lesson }) }) }),
      upsert: async () => ({ error: h.writeErrors[table] ?? null }),
    }),
  })),
}))
let employeeLink: 'ok' | 'failed' | 'none' = 'ok'
vi.mock('@/lib/auth', () => ({
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => (employeeLink === 'ok' ? { employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false } : { employeeId: null, readFailed: employeeLink === 'failed' }), findEmployeeIdForUser: vi.fn(async () => 'e-1'),
  getMyEmployeeId: vi.fn(),
  getMyProfile: vi.fn(),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: vi.fn(() => ({ message: 'rate limited' })),
}))
vi.mock('@/lib/training/reopen', () => ({ reopenModule: h.reopenModule }))
vi.mock('@/lib/training/enroll', () => ({
  enrollInTargetedCurricula: vi.fn(), enrollmentSyncIsFresh: vi.fn(), stampEnrollmentSync: vi.fn(),
}))
vi.mock('@/lib/training/completion', () => ({ recomputeAndFlipEnrollment: vi.fn(), curriculumIdForLesson: vi.fn() }))

describe('portal training actions — behaviour', () => {
  beforeEach(() => {
    h.revalidatePath.mockClear(); h.reopenModule.mockReset()
    h.lesson = { id: 'l-1', type: 'acknowledgement', ack_requires_signature: false, module_id: 'm-1', training_modules: { status: 'published', version: 1 } }
    h.writeErrors = {}
  })
  it("retakeModule('m-1') returns ok and never revalidates", async () => {
    h.reopenModule.mockResolvedValue({ ok: true })
    const { retakeModule } = await import('../actions')
    const res = await retakeModule('m-1')
    expect(res).toEqual({ ok: true })
    expect(h.reopenModule).toHaveBeenCalledTimes(1)
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })

  it("markLessonComplete('l-1') returns ok and revalidates the lesson page once", async () => {
    const { markLessonComplete } = await import('../actions')
    expect(await markLessonComplete('l-1')).toEqual({ ok: true })
    expect(h.revalidatePath).toHaveBeenCalledTimes(1)
    expect(h.revalidatePath).toHaveBeenCalledWith('/dashboard/training/lesson/l-1')
  })

  it('markLessonComplete does not revalidate when the lesson is unavailable or the write fails', async () => {
    const { markLessonComplete } = await import('../actions')
    h.lesson = null
    expect(await markLessonComplete('l-1')).toEqual({ ok: false, error: 'Lesson not available.' })
    h.lesson = { id: 'l-1', module_id: 'm-1', training_modules: { status: 'published' } }
    h.writeErrors = { training_lesson_progress: { message: 'boom' } }
    expect(await markLessonComplete('l-1')).toEqual({ ok: false, error: 'Could not save your progress. Please try again.' })
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })

  it("signAcknowledgement('l-1') returns ok and revalidates the lesson page once", async () => {
    const { signAcknowledgement } = await import('../actions')
    expect(await signAcknowledgement('l-1')).toEqual({ ok: true })
    expect(h.revalidatePath).toHaveBeenCalledTimes(1)
    expect(h.revalidatePath).toHaveBeenCalledWith('/dashboard/training/lesson/l-1')
  })

  it('signAcknowledgement never revalidates a returned failure (its caller refreshes instead)', async () => {
    const { signAcknowledgement } = await import('../actions')
    // signature saved but the progress write failed: the caller repaints, so no revalidate
    h.writeErrors = { training_lesson_progress: { message: 'progress boom' } }
    expect(await signAcknowledgement('l-1')).toEqual({ ok: false, error: 'Your acknowledgement is recorded, but the lesson is not marked complete yet. Please try again.' })
    expect(h.revalidatePath).not.toHaveBeenCalled()
    h.writeErrors = { training_acknowledgements: { message: 'ack boom' } }
    expect(await signAcknowledgement('l-1')).toEqual({ ok: false, error: 'Could not save your acknowledgement. Please try again.' })
    h.lesson = null
    expect((await signAcknowledgement('l-1')).ok).toBe(false)
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })
})

// #2096: currentEmployee — a failed employees read is "could not verify", not "no training profile is linked".
describe('training currentEmployee (via retakeModule): employee-link read failure', () => {
  it('a failed read is the retryable message and reopens nothing', async () => {
    employeeLink = 'failed'; h.reopenModule.mockReset()
    try {
      const { retakeModule } = await import('../actions')
      expect(await retakeModule('m-1')).toEqual({ ok: false, error: 'Could not verify your account right now. Please try again.' })
      expect(h.reopenModule).not.toHaveBeenCalled()
    } finally { employeeLink = 'ok' }
  })
  it('a genuine no-link keeps its message', async () => {
    employeeLink = 'none'
    try {
      const { retakeModule } = await import('../actions')
      expect(await retakeModule('m-1')).toEqual({ ok: false, error: 'No training profile is linked to your account.' })
    } finally { employeeLink = 'ok' }
  })
})
