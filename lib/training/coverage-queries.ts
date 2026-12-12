// lib/training/coverage-queries.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadTargetingUniverse } from '@/lib/training/targeting-bulk'
import {
  summarizeTrackCoverage, summarizeOverallCoverage, decideTrainingCoverageVerdict,
  type TrackCoverage, type OverallCoverage, type TrainingCoverageVerdict,
  type CoverageMember, type OverallMember,
} from '@/lib/training/coverage'

export interface TrainingCoveragePanelData {
  overall: OverallCoverage
  verdict: TrainingCoverageVerdict
  tracks: TrackCoverage[]
  /** ISO timestamp the figures were computed at, so a cached page can say so */
  computedAt: string
}

export async function loadTrainingCoverage(): Promise<TrainingCoveragePanelData> {
  const admin = createAdminClient()
  const universe = await loadTargetingUniverse(admin)

  // Activity + completion per (employee, curriculum). The view is the same one
  // the stuck sweep reads; it has no `id`, so its natural key is the tiebreak.
  const progress = await fetchAllRows<any>(
    () => (admin as any)
      .from('v_training_required_complete')
      .select('employee_id, curriculum_id, last_activity_at, required_complete'),
    1000,
    { tiebreak: ['employee_id', 'curriculum_id'] },
  )
  const progressByKey = new Map<string, { started: boolean; complete: boolean }>()
  for (const p of progress ?? []) {
    progressByKey.set(`${p.employee_id}:${p.curriculum_id}`, {
      started: p.last_activity_at != null,
      complete: !!p.required_complete,
    })
  }

  const membersByCurriculum = new Map<string, CoverageMember[]>()
  const overallMembers: OverallMember[] = []

  for (const e of universe.employees) {
    const targeted = universe.targeted.get(e.employeeId) ?? []
    const enrolledSet = universe.enrolled.get(e.employeeId) ?? new Set<string>()
    const hasAccount = e.userIds.length > 0
    let enrolledCount = 0, startedCount = 0, completeCount = 0

    for (const curriculumId of targeted) {
      const prog = progressByKey.get(`${e.employeeId}:${curriculumId}`)
      const member: CoverageMember = {
        employeeId: e.employeeId,
        hasAccount,
        enrolled: enrolledSet.has(curriculumId),
        started: prog?.started ?? false,
        complete: prog?.complete ?? false,
      }
      if (member.enrolled) enrolledCount += 1
      if (member.started) startedCount += 1
      if (member.complete) completeCount += 1
      const list = membersByCurriculum.get(curriculumId) ?? []
      list.push(member)
      membersByCurriculum.set(curriculumId, list)
    }

    overallMembers.push({
      employeeId: e.employeeId,
      hasAccount,
      targetedCount: targeted.length,
      enrolledCount, startedCount, completeCount,
    })
  }

  const tracks = universe.curricula.map((c) =>
    summarizeTrackCoverage(
      { curriculumId: c.id, curriculumName: c.name, isDefault: c.isDefault },
      membersByCurriculum.get(c.id) ?? [],
    ))

  const overall = summarizeOverallCoverage(overallMembers)
  return {
    overall,
    verdict: decideTrainingCoverageVerdict(overall),
    tracks,
    computedAt: new Date().toISOString(),
  }
}
