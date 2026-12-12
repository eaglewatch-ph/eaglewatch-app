import type { LessonType, ModuleToc, TocStep } from '@/types/training'

interface LessonLite {
  id: string
  position: number
  type: LessonType
  title: string
  ack_requires_signature: boolean
}

export interface BuildModuleTocInput {
  moduleId: string
  moduleTitle: string
  lessons: LessonLite[]
  completedLessonIds: Set<string>
  signedAckLessonIds: Set<string>
  hasExam: boolean
  examPassed: boolean
  /** which step the guard is currently on (so the TOC can highlight it) */
  current: { kind: 'lesson'; lessonId: string } | { kind: 'exam' }
  /** admin ?as= preview — carried through every TOC link so navigation stays read-only */
  as?: string
}

/**
 * Build a module's table of contents: its lessons in position order, then the
 * module exam (when it has one). Pure — the loaders fetch the rows, this shapes
 * the navigable step list + per-step state for the in-page TOC.
 *
 * State rules:
 * - a lesson is `done` when its progress is completed (or, for a signature
 *   acknowledgement, when it's signed); the current step is `current`;
 *   otherwise `available` (lessons are never locked — a guard can revisit any).
 * - the exam is `locked` until every lesson is done, `done` once passed,
 *   `current` while on the exam page, else `available`.
 */
export function buildModuleToc(input: BuildModuleTocInput): ModuleToc {
  const withAs = (href: string) =>
    input.as ? `${href}${href.includes('?') ? '&' : '?'}as=${input.as}` : href

  const lessonDone = (l: LessonLite) =>
    l.type === 'acknowledgement' && l.ack_requires_signature
      ? input.signedAckLessonIds.has(l.id)
      : input.completedLessonIds.has(l.id)

  const ordered = [...input.lessons].sort((a, b) => a.position - b.position)
  const allLessonsDone = ordered.every(lessonDone)

  const steps: TocStep[] = ordered.map((l) => ({
    key: l.id,
    title: l.title,
    type: l.type,
    href: withAs(`/dashboard/training/lesson/${l.id}`),
    state:
      input.current.kind === 'lesson' && input.current.lessonId === l.id
        ? 'current'
        : lessonDone(l)
          ? 'done'
          : 'available',
  }))

  if (input.hasExam) {
    steps.push({
      key: 'exam',
      title: 'Module exam',
      type: 'exam',
      href: withAs(`/dashboard/training/exam/${input.moduleId}`),
      state:
        input.current.kind === 'exam'
          ? 'current'
          : input.examPassed
            ? 'done'
            : allLessonsDone
              ? 'available'
              : 'locked',
    })
  }

  return { moduleId: input.moduleId, moduleTitle: input.moduleTitle, steps }
}
