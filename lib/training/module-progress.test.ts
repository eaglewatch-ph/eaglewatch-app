import { describe, it, expect } from 'vitest'
import {
  buildModuleProgressIndex,
  buildModulePendingCounts,
  type ModuleProgressInput,
  type TrainingModuleMeta,
} from './module-progress'

const CURR = 'curr-1'

function mod(id: string, position: number, title = id): TrainingModuleMeta {
  return { id, curriculumId: CURR, title, position }
}

/** Minimal input builder — every collection defaults to empty. */
function input(over: Partial<ModuleProgressInput> = {}): ModuleProgressInput {
  return {
    employeeIds: ['e1'],
    modules: [],
    totals: new Map(),
    lessonModule: new Map(),
    ackLessonIds: new Set(),
    examModule: new Map(),
    completedLessons: [],
    acknowledgements: [],
    examPasses: [],
    ...over,
  }
}

describe('buildModuleProgressIndex', () => {
  it('marks a module with zero steps complete for everyone (mirrors the view)', () => {
    // The view's per_emp_mod_calc: WHEN steps_total = 0 THEN module_complete = 1.
    const idx = buildModuleProgressIndex(input({
      employeeIds: ['e1', 'e2'],
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 0, acksTotal: 0, hasExam: 0 }]]),
    }))
    expect(idx.get('e1')!.get('m1')!.complete).toBe(true)
    expect(idx.get('e2')!.get('m1')!.complete).toBe(true)
    // Nothing contributed a timestamp, so there is no completion date to show.
    expect(idx.get('e1')!.get('m1')!.completedAt).toBeNull()
  })

  it('gives every requested employee an entry, including guards with no activity', () => {
    const idx = buildModuleProgressIndex(input({
      employeeIds: ['e1', 'idle'],
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 1, acksTotal: 0, hasExam: 0 }]]),
      lessonModule: new Map([['l1', 'm1']]),
      completedLessons: [{ employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-01T00:00:00Z' }],
    }))
    expect(idx.get('e1')!.get('m1')!.complete).toBe(true)
    expect(idx.get('idle')!.get('m1')).toEqual({
      moduleId: 'm1', title: 'm1', complete: false, completedAt: null,
    })
  })

  it('counts a signature-ack lesson TWICE — as a lesson and as an ack (view quirk 1)', () => {
    // One ack lesson → lessonsTotal 1 + acksTotal 1 = 2 steps. Completing the
    // lesson alone is 1/2, so the module must NOT read complete yet.
    const base = {
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 1, acksTotal: 1, hasExam: 0 }]]),
      lessonModule: new Map([['l1', 'm1']]),
      ackLessonIds: new Set(['l1']),
    }
    const lessonOnly = buildModuleProgressIndex(input({
      ...base,
      completedLessons: [{ employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-01T00:00:00Z' }],
    }))
    expect(lessonOnly.get('e1')!.get('m1')!.complete).toBe(false)

    const both = buildModuleProgressIndex(input({
      ...base,
      completedLessons: [{ employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-01T00:00:00Z' }],
      acknowledgements: [{ employeeId: 'e1', lessonId: 'l1', ackAt: '2026-07-02T00:00:00Z' }],
    }))
    const entry = both.get('e1')!.get('m1')!
    expect(entry.complete).toBe(true)
    // completedAt is the LATEST contributing stamp.
    expect(entry.completedAt).toBe('2026-07-02T00:00:00Z')
  })

  it('ignores acknowledgements on lessons that do not require a signature', () => {
    // Mirrors the view's ack_done_agg join predicate: only
    // type='acknowledgement' AND ack_requires_signature lessons count.
    const idx = buildModuleProgressIndex(input({
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 1, acksTotal: 0, hasExam: 0 }]]),
      lessonModule: new Map([['l1', 'm1']]),
      ackLessonIds: new Set(),                                     // l1 is NOT an ack lesson
      acknowledgements: [{ employeeId: 'e1', lessonId: 'l1', ackAt: '2026-07-02T00:00:00Z' }],
    }))
    // The stray ack contributed nothing, so 0/1 steps.
    expect(idx.get('e1')!.get('m1')!.complete).toBe(false)
  })

  it('counts an exam as exactly one step however many passes exist, keeping the latest stamp', () => {
    const idx = buildModuleProgressIndex(input({
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 0, acksTotal: 0, hasExam: 1 }]]),
      examModule: new Map([['x1', 'm1'], ['x2', 'm1']]),
      examPasses: [
        { employeeId: 'e1', examId: 'x1', submittedAt: '2026-07-01T00:00:00Z' },
        { employeeId: 'e1', examId: 'x2', submittedAt: '2026-07-05T00:00:00Z' },
      ],
    }))
    const entry = idx.get('e1')!.get('m1')!
    // Two passes must not push stepsDone to 2 (which under the `===` rule would
    // read as INCOMPLETE against a 1-step module).
    expect(entry.complete).toBe(true)
    expect(entry.completedAt).toBe('2026-07-05T00:00:00Z')
  })

  it('still completes when a lesson is re-acknowledged after a content-version bump', () => {
    // `training_acknowledgements` is unique per (employee, lesson,
    // content_version), so re-acknowledging writes a SECOND row. Counting both
    // would push stepsDone to 3 against a 2-step total — which the old
    // `=`-based view reported as INCOMPLETE, silently un-completing a guard who
    // had done MORE than required. Deduped per (employee, lesson) now, matching
    // migration 20260806120000. This is the regression this pair guards.
    const idx = buildModuleProgressIndex(input({
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 1, acksTotal: 1, hasExam: 0 }]]),
      lessonModule: new Map([['l1', 'm1']]),
      ackLessonIds: new Set(['l1']),
      completedLessons: [{ employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-01T00:00:00Z' }],
      acknowledgements: [
        { employeeId: 'e1', lessonId: 'l1', ackAt: '2026-07-02T00:00:00Z' },
        { employeeId: 'e1', lessonId: 'l1', ackAt: '2026-07-03T00:00:00Z' },   // v2 re-ack
      ],
    }))
    const entry = idx.get('e1')!.get('m1')!
    expect(entry.complete).toBe(true)
    // The duplicate still contributes its timestamp, so the date shown is the
    // LATEST acknowledgement rather than the superseded one.
    expect(entry.completedAt).toBe('2026-07-03T00:00:00Z')
  })

  it('does not let a duplicate completion satisfy a DIFFERENT outstanding step', () => {
    // The dedupe must be per (employee, lesson), not a blanket "one step per
    // module" — two distinct lessons must still count as two.
    const twoLessons = {
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 2, acksTotal: 0, hasExam: 0 }]]),
      lessonModule: new Map([['l1', 'm1'], ['l2', 'm1']]),
    }
    // Same lesson twice → 1 of 2 steps, still incomplete.
    expect(buildModuleProgressIndex(input({
      ...twoLessons,
      completedLessons: [
        { employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-01T00:00:00Z' },
        { employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-02T00:00:00Z' },
      ],
    })).get('e1')!.get('m1')!.complete).toBe(false)
    // Two different lessons → 2 of 2, complete.
    expect(buildModuleProgressIndex(input({
      ...twoLessons,
      completedLessons: [
        { employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-01T00:00:00Z' },
        { employeeId: 'e1', lessonId: 'l2', completedAt: '2026-07-02T00:00:00Z' },
      ],
    })).get('e1')!.get('m1')!.complete).toBe(true)
  })

  it('keeps one guard\'s duplicate from bleeding into another guard', () => {
    const idx = buildModuleProgressIndex(input({
      employeeIds: ['e1', 'e2'],
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 1, acksTotal: 0, hasExam: 0 }]]),
      lessonModule: new Map([['l1', 'm1']]),
      completedLessons: [
        { employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-01T00:00:00Z' },
        { employeeId: 'e1', lessonId: 'l1', completedAt: '2026-07-02T00:00:00Z' },
      ],
    }))
    expect(idx.get('e1')!.get('m1')!.complete).toBe(true)
    expect(idx.get('e2')!.get('m1')!.complete).toBe(false)
  })

  it('ignores lessons and exams belonging to modules outside the requested set', () => {
    const idx = buildModuleProgressIndex(input({
      modules: [mod('m1', 1)],
      totals: new Map([['m1', { lessonsTotal: 1, acksTotal: 0, hasExam: 0 }]]),
      lessonModule: new Map([['l1', 'm1'], ['lOther', 'mOther']]),
      completedLessons: [{ employeeId: 'e1', lessonId: 'lOther', completedAt: '2026-07-01T00:00:00Z' }],
    }))
    expect(idx.get('e1')!.get('m1')!.complete).toBe(false)
    expect(idx.get('e1')!.has('mOther')).toBe(false)
  })

  it('orders entries by position, then title', () => {
    const idx = buildModuleProgressIndex(input({
      modules: [mod('c', 3), mod('a', 1), mod('b2', 2, 'zeta'), mod('b1', 2, 'alpha')],
      totals: new Map(),
    }))
    expect([...idx.get('e1')!.keys()]).toEqual(['a', 'b1', 'b2', 'c'])
  })
})

describe('buildModulePendingCounts', () => {
  const modules = [mod('m1', 1), mod('m2', 2), mod('m3', 3)]

  it('counts only incomplete entries and keeps finished modules at 0', () => {
    const counts = buildModulePendingCounts([
      { curriculumId: CURR, moduleProgress: [
        { moduleId: 'm1', title: 'm1', complete: false, completedAt: null },
        { moduleId: 'm2', title: 'm2', complete: true, completedAt: '2026-07-01T00:00:00Z' },
      ] },
      { curriculumId: CURR, moduleProgress: [
        { moduleId: 'm1', title: 'm1', complete: false, completedAt: null },
        { moduleId: 'm2', title: 'm2', complete: false, completedAt: null },
      ] },
    ], modules)
    // m3 has no rows at all but must still be present, so its chip renders as
    // "done" rather than silently vanishing.
    expect(counts).toEqual({ m1: 2, m2: 1, m3: 0 })
  })

  it('ignores entries for modules outside the chip list', () => {
    const counts = buildModulePendingCounts([
      { curriculumId: 'other', moduleProgress: [
        { moduleId: 'stranger', title: 's', complete: false, completedAt: null },
      ] },
    ], modules)
    expect(counts).toEqual({ m1: 0, m2: 0, m3: 0 })
  })

  it('returns an all-zero map for an empty row set', () => {
    expect(buildModulePendingCounts([], modules)).toEqual({ m1: 0, m2: 0, m3: 0 })
  })
})
