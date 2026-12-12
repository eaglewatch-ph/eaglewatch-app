import { describe, it, expect } from 'vitest'
import { buildModuleToc } from './toc'

const lessons = [
  { id: 'v', position: 0, type: 'video' as const, title: 'Video Lesson', ack_requires_signature: false },
  { id: 'g', position: 1, type: 'guide' as const, title: 'Study Guide', ack_requires_signature: false },
  { id: 'a', position: 2, type: 'acknowledgement' as const, title: 'Acknowledgement', ack_requires_signature: true },
]

describe('buildModuleToc', () => {
  it('orders lessons by position then appends the exam', () => {
    const toc = buildModuleToc({
      moduleId: 'm1', moduleTitle: 'Module 1', lessons: [...lessons].reverse(),
      completedLessonIds: new Set(), signedAckLessonIds: new Set(),
      hasExam: true, examPassed: false, current: { kind: 'lesson', lessonId: 'v' },
    })
    expect(toc.steps.map((s) => s.key)).toEqual(['v', 'g', 'a', 'exam'])
  })

  it('marks the current lesson current, completed lessons done, others available', () => {
    const toc = buildModuleToc({
      moduleId: 'm1', moduleTitle: 'Module 1', lessons,
      completedLessonIds: new Set(['v']), signedAckLessonIds: new Set(),
      hasExam: true, examPassed: false, current: { kind: 'lesson', lessonId: 'g' },
    })
    expect(toc.steps.find((s) => s.key === 'v')!.state).toBe('done')
    expect(toc.steps.find((s) => s.key === 'g')!.state).toBe('current')
    expect(toc.steps.find((s) => s.key === 'a')!.state).toBe('available')
  })

  it('treats a signature acknowledgement as done only when signed, not merely completed', () => {
    const toc = buildModuleToc({
      moduleId: 'm1', moduleTitle: 'Module 1', lessons,
      completedLessonIds: new Set(['a']), signedAckLessonIds: new Set(),
      hasExam: false, examPassed: false, current: { kind: 'lesson', lessonId: 'v' },
    })
    expect(toc.steps.find((s) => s.key === 'a')!.state).toBe('available')
  })

  it('locks the exam until all lessons are done, then makes it available', () => {
    const partial = buildModuleToc({
      moduleId: 'm1', moduleTitle: 'Module 1', lessons,
      completedLessonIds: new Set(['v', 'g']), signedAckLessonIds: new Set(),
      hasExam: true, examPassed: false, current: { kind: 'lesson', lessonId: 'g' },
    })
    expect(partial.steps.find((s) => s.key === 'exam')!.state).toBe('locked')

    const done = buildModuleToc({
      moduleId: 'm1', moduleTitle: 'Module 1', lessons,
      completedLessonIds: new Set(['v', 'g']), signedAckLessonIds: new Set(['a']),
      hasExam: true, examPassed: false, current: { kind: 'lesson', lessonId: 'g' },
    })
    expect(done.steps.find((s) => s.key === 'exam')!.state).toBe('available')
  })

  it('marks the exam done when passed and current when on the exam', () => {
    const passed = buildModuleToc({
      moduleId: 'm1', moduleTitle: 'Module 1', lessons,
      completedLessonIds: new Set(['v', 'g']), signedAckLessonIds: new Set(['a']),
      hasExam: true, examPassed: true, current: { kind: 'exam' },
    })
    // current wins over done for the step you're on
    expect(passed.steps.find((s) => s.key === 'exam')!.state).toBe('current')

    const elsewhere = buildModuleToc({
      moduleId: 'm1', moduleTitle: 'Module 1', lessons,
      completedLessonIds: new Set(['v', 'g']), signedAckLessonIds: new Set(['a']),
      hasExam: true, examPassed: true, current: { kind: 'lesson', lessonId: 'v' },
    })
    expect(elsewhere.steps.find((s) => s.key === 'exam')!.state).toBe('done')
  })

  it('carries the ?as= preview param through every link', () => {
    const toc = buildModuleToc({
      moduleId: 'm1', moduleTitle: 'Module 1', lessons,
      completedLessonIds: new Set(), signedAckLessonIds: new Set(),
      hasExam: true, examPassed: false, current: { kind: 'lesson', lessonId: 'v' }, as: 'emp-9',
    })
    expect(toc.steps.find((s) => s.key === 'g')!.href).toBe('/dashboard/training/lesson/g?as=emp-9')
    expect(toc.steps.find((s) => s.key === 'exam')!.href).toBe('/dashboard/training/exam/m1?as=emp-9')
  })
})
