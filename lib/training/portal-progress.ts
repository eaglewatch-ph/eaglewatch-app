import type { ModuleProgress, ModuleProgressState } from '@/types/training'

export interface PortalModuleInput {
  id: string
  isRequired: boolean
  hasExam: boolean
  lessonIds: string[]
  requiredAckLessonIds: string[]
}

export interface PortalProgressInput {
  modules: PortalModuleInput[]
  completedLessonIds: Set<string>
  signedAckLessonIds: Set<string>
  /** Modules whose exam has been passed. Empty in Plan 2; populated in Plan 3. */
  passedExamModuleIds: Set<string>
}

export interface PortalProgressResult {
  overallPct: number
  requiredComplete: boolean
  perModule: ModuleProgress[]
  /** Sum of stepsTotal over REQUIRED modules only. 0 means the curriculum has no required steps. */
  requiredStepsTotal: number
  /** Round( sum of stepsDone over ALL modules / sum of stepsTotal over ALL modules * 100 ).
   *  Falls back to 100 when ALL modules have 0 total steps (same divide-by-zero convention as overallPct). */
  allStepsPct: number
}

function moduleProgress(m: PortalModuleInput, input: PortalProgressInput): ModuleProgress {
  const lessonsDone = m.lessonIds.filter((id) => input.completedLessonIds.has(id)).length
  const acksDone = m.requiredAckLessonIds.filter((id) => input.signedAckLessonIds.has(id)).length
  const examPassed = m.hasExam && input.passedExamModuleIds.has(m.id)
  const stepsTotal = m.lessonIds.length + m.requiredAckLessonIds.length + (m.hasExam ? 1 : 0)
  const stepsDone = lessonsDone + acksDone + (examPassed ? 1 : 0)
  const lessonsAndAcksDone =
    lessonsDone === m.lessonIds.length && acksDone === m.requiredAckLessonIds.length

  let state: ModuleProgressState
  if (stepsTotal === 0) state = 'complete'
  else if (stepsDone === stepsTotal) state = 'complete'
  else if (lessonsAndAcksDone && m.hasExam && !examPassed) state = 'ready_for_exam'
  else if (stepsDone === 0) state = 'not_started'
  else state = 'in_progress'

  return { moduleId: m.id, state, stepsDone, stepsTotal }
}

export function computeCurriculumProgress(input: PortalProgressInput): PortalProgressResult {
  const perModule = input.modules.map((m) => moduleProgress(m, input))

  const required = input.modules
    .map((m, i) => ({ m, p: perModule[i] }))
    .filter(({ m }) => m.isRequired)

  const totalSteps = required.reduce((s, { p }) => s + p.stepsTotal, 0)
  const doneSteps = required.reduce((s, { p }) => s + p.stepsDone, 0)
  const overallPct = totalSteps === 0 ? 100 : Math.round((doneSteps / totalSteps) * 100)
  const requiredComplete = required.every(({ p }) => p.state === 'complete')

  const allTotal = perModule.reduce((s, p) => s + p.stepsTotal, 0)
  const allDone = perModule.reduce((s, p) => s + p.stepsDone, 0)
  const allStepsPct = allTotal === 0 ? 100 : Math.round((allDone / allTotal) * 100)

  return { overallPct, requiredComplete, perModule, requiredStepsTotal: totalSteps, allStepsPct }
}
