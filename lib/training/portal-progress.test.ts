import { describe, it, expect } from 'vitest'
import { computeCurriculumProgress, type PortalProgressInput } from './portal-progress'

const base: PortalProgressInput = {
  modules: [
    { id: 'm1', isRequired: true, hasExam: true,
      lessonIds: ['l1', 'l2'], requiredAckLessonIds: [] },
    { id: 'm2', isRequired: true, hasExam: false,
      lessonIds: ['l3'], requiredAckLessonIds: ['l3'] },
  ],
  completedLessonIds: new Set<string>(),
  signedAckLessonIds: new Set<string>(),
  passedExamModuleIds: new Set<string>(),
}

describe('computeCurriculumProgress', () => {
  it('reports not_started with zero progress for a fresh guard', () => {
    const r = computeCurriculumProgress(base)
    expect(r.overallPct).toBe(0)
    expect(r.requiredComplete).toBe(false)
    expect(r.perModule.map((m) => m.state)).toEqual(['not_started', 'not_started'])
  })

  it('counts completed lessons + signed acks toward steps', () => {
    const r = computeCurriculumProgress({
      ...base,
      completedLessonIds: new Set(['l1', 'l3']),
      signedAckLessonIds: new Set(['l3']),
    })
    expect(r.overallPct).toBe(60)
    const m1 = r.perModule.find((m) => m.moduleId === 'm1')!
    const m2 = r.perModule.find((m) => m.moduleId === 'm2')!
    expect(m1.state).toBe('in_progress')
    expect(m2.state).toBe('complete')
    expect(r.requiredComplete).toBe(false)
  })

  it('caps an exam-bearing module at ready_for_exam until its exam is passed', () => {
    const r = computeCurriculumProgress({
      ...base,
      completedLessonIds: new Set(['l1', 'l2', 'l3']),
      signedAckLessonIds: new Set(['l3']),
    })
    const m1 = r.perModule.find((m) => m.moduleId === 'm1')!
    expect(m1.state).toBe('ready_for_exam')
    expect(m1.stepsDone).toBe(2)
    expect(m1.stepsTotal).toBe(3)
    expect(r.requiredComplete).toBe(false)
  })

  it('marks an exam module complete once it is in passedExamModuleIds (Plan 3 path)', () => {
    const r = computeCurriculumProgress({
      ...base,
      completedLessonIds: new Set(['l1', 'l2', 'l3']),
      signedAckLessonIds: new Set(['l3']),
      passedExamModuleIds: new Set(['m1']),
    })
    expect(r.overallPct).toBe(100)
    expect(r.requiredComplete).toBe(true)
    expect(r.perModule.every((m) => m.state === 'complete')).toBe(true)
  })

  it('ignores optional modules in overallPct and requiredComplete', () => {
    const r = computeCurriculumProgress({
      modules: [
        { id: 'req', isRequired: true, hasExam: false, lessonIds: ['a'], requiredAckLessonIds: [] },
        { id: 'opt', isRequired: false, hasExam: true, lessonIds: ['b'], requiredAckLessonIds: [] },
      ],
      completedLessonIds: new Set(['a']),
      signedAckLessonIds: new Set(),
      passedExamModuleIds: new Set(),
    })
    expect(r.overallPct).toBe(100)
    expect(r.requiredComplete).toBe(true)
  })

  it('treats a module with no steps as complete and avoids divide-by-zero', () => {
    const r = computeCurriculumProgress({
      modules: [{ id: 'empty', isRequired: true, hasExam: false, lessonIds: [], requiredAckLessonIds: [] }],
      completedLessonIds: new Set(),
      signedAckLessonIds: new Set(),
      passedExamModuleIds: new Set(),
    })
    expect(r.overallPct).toBe(100)
    expect(r.perModule[0].state).toBe('complete')
    expect(r.requiredComplete).toBe(true)
  })

  // ── allStepsPct / requiredStepsTotal fallback (Task B) ─────────────────────

  it('all-optional curriculum: overallPct is vacuous 100, allStepsPct reflects real progress', () => {
    // 2 optional modules: 4 total steps, 1 done → 25 %
    const r = computeCurriculumProgress({
      modules: [
        { id: 'o1', isRequired: false, hasExam: false, lessonIds: ['a', 'b'], requiredAckLessonIds: [] },
        { id: 'o2', isRequired: false, hasExam: false, lessonIds: ['c', 'd'], requiredAckLessonIds: [] },
      ],
      completedLessonIds: new Set(['a']),
      signedAckLessonIds: new Set(),
      passedExamModuleIds: new Set(),
    })
    // required-only numbers are vacuous (no required steps)
    expect(r.requiredStepsTotal).toBe(0)
    expect(r.overallPct).toBe(100)
    // all-steps reflects real fraction: 1/4 = 25 %
    expect(r.allStepsPct).toBe(25)
  })

  it('curriculum with required modules: overallPct is required-only, allStepsPct is also present', () => {
    // m1 required (2 lessons + exam = 3 steps, 0 done)
    // m2 required (1 lesson + 1 ack = 2 steps, 2 done)
    const r = computeCurriculumProgress({
      modules: [
        { id: 'm1', isRequired: true, hasExam: true, lessonIds: ['l1', 'l2'], requiredAckLessonIds: [] },
        { id: 'm2', isRequired: true, hasExam: false, lessonIds: ['l3'], requiredAckLessonIds: ['l3'] },
      ],
      completedLessonIds: new Set(['l3']),
      signedAckLessonIds: new Set(['l3']),
      passedExamModuleIds: new Set(),
    })
    // required total = 5 steps, done = 2 → 40 %
    expect(r.requiredStepsTotal).toBe(5)
    expect(r.overallPct).toBe(40)
    // all modules are required here, so allStepsPct === overallPct
    expect(r.allStepsPct).toBe(40)
  })

  it('all-optional curriculum with 0 total steps: allStepsPct falls back to 100 (divide-by-zero convention)', () => {
    const r = computeCurriculumProgress({
      modules: [
        { id: 'empty', isRequired: false, hasExam: false, lessonIds: [], requiredAckLessonIds: [] },
      ],
      completedLessonIds: new Set(),
      signedAckLessonIds: new Set(),
      passedExamModuleIds: new Set(),
    })
    expect(r.requiredStepsTotal).toBe(0)
    expect(r.allStepsPct).toBe(100)
  })
})
