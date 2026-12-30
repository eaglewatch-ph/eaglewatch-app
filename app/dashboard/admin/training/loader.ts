import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { TrainingReadError, assertRead } from '@/lib/training/read-error'
import type { ModuleWithDetail, TrainingCurriculum } from '@/types/training'

/** assertRead, plus the dropped request that comes back with no `.error` (status 0): not an empty result either. */
function assertArrived(result: { error?: unknown; status?: number }, read: string): void {
  assertRead(result, read)
  if (result.status === 0) throw new TrainingReadError(read)
}

export async function getModulesWithDetail(curriculumId: string): Promise<ModuleWithDetail[]> {
  const supabase = await createClient()
  const modules = await (supabase as any)
    .from('training_modules').select('*').eq('curriculum_id', curriculumId)
    .order('position', { ascending: true })
  assertArrived(modules, 'training_modules')
  const list = (modules.data ?? []) as ModuleWithDetail[]
  if (list.length === 0) return []

  const ids = list.map((m) => m.id)
  const lessonRes = await (supabase as any)
    .from('training_lessons').select('*').in('module_id', ids).order('position', { ascending: true })
  assertArrived(lessonRes, 'training_lessons')
  const examRes = await (supabase as any)
    .from('training_exams').select('*').in('module_id', ids)
  assertArrived(examRes, 'training_exams')
  const lessons: any[] = lessonRes.data ?? []
  const exams: any[] = examRes.data ?? []
  const examIds = exams.map((e) => e.id)
  // count only active questions, to match the publish gate in setModuleStatus. Paged: a curriculum can hold more than 1,000.
  const questions = examIds.length
    ? await fetchAllRows<{ id: string; exam_id: string }>(() => (supabase as any)
        .from('training_exam_questions').select('id, exam_id').in('exam_id', examIds).eq('active', true))
    : []

  return list.map((m) => {
    const exam = exams.find((e) => e.module_id === m.id) ?? null
    const qCount = exam ? questions.filter((q) => q.exam_id === exam.id).length : 0
    return {
      ...m,
      lessons: lessons.filter((l) => l.module_id === m.id),
      exam,
      questionCount: qCount,
    }
  })
}

export async function getAllCurricula(): Promise<TrainingCurriculum[]> {
  const supabase = await createClient()
  const res = await (supabase as any)
    .from('training_curricula').select('*').order('is_default', { ascending: false }).order('name')
  assertArrived(res, 'training_curricula')
  return (res.data ?? []) as TrainingCurriculum[]
}

export interface CurriculumModuleLite { id: string; title: string }

export interface ModuleCadenceOverride {
  moduleId: string
  moduleTitle: string
  mode: 'interval' | 'never'
  value: number | null
  unit: 'months' | 'days' | null
}

export interface AssignmentTargetView {
  id: string
  name: string
  /** track-level override (module_id null), mode-aware; null = inherits module defaults */
  cadence: { mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null } | null
  /** per-module overrides at this target */
  moduleOverrides: ModuleCadenceOverride[]
}

export interface PositionTargetView {
  position: string
  /** distinct active-workforce employees holding this position at any detachment */
  count: number
}

export interface CurriculumAssignmentsView {
  detachments: AssignmentTargetView[]
  clients: AssignmentTargetView[]
  positions: PositionTargetView[]
  modules: CurriculumModuleLite[]
  reachCount: number
  hasPublishedRequiredModule: boolean
}

export async function getCurriculumAssignments(curriculumId: string): Promise<CurriculumAssignmentsView> {
  const { createAdminClient } = await import('@/lib/supabase/admin')
  const { countGuardsReached } = await import('@/lib/training/assignment')
  const admin: any = createAdminClient()

  const [rowRes, covRes, modRes] = await Promise.all([
    admin.from('training_curriculum_assignments')
      .select('detachment_id, client_id, position, detachments(name), clients(name)')
      .eq('curriculum_id', curriculumId),
    admin.from('training_cadence_overrides')
      .select('module_id, detachment_id, client_id, mode, refresher_interval_value, refresher_interval_unit')
      .eq('curriculum_id', curriculumId),
    admin.from('training_modules')
      .select('id, title').eq('curriculum_id', curriculumId).order('position', { ascending: true }),
  ])
  assertArrived(rowRes, 'training_curriculum_assignments')
  assertArrived(covRes, 'training_cadence_overrides')
  assertArrived(modRes, 'training_modules')
  const { data: rows } = rowRes
  const { data: covRows } = covRes
  const { data: modRows } = modRes

  const modules: CurriculumModuleLite[] = (modRows ?? []).map((m: any) => ({ id: m.id, title: m.title }))
  const titleById = new Map<string, string>(modules.map((m) => [m.id, m.title]))

  const trackByDet = new Map<string, AssignmentTargetView['cadence']>()
  const trackByClient = new Map<string, AssignmentTargetView['cadence']>()
  const modByDet = new Map<string, ModuleCadenceOverride[]>()
  const modByClient = new Map<string, ModuleCadenceOverride[]>()
  for (const c of (covRows ?? []) as any[]) {
    const cad = { mode: c.mode as 'interval' | 'never', value: c.refresher_interval_value ?? null, unit: c.refresher_interval_unit ?? null }
    const key = c.detachment_id ?? c.client_id
    if (!key) continue
    if (c.module_id === null) {
      ;(c.detachment_id ? trackByDet : trackByClient).set(key, cad)
    } else {
      const mo: ModuleCadenceOverride = { moduleId: c.module_id, moduleTitle: titleById.get(c.module_id) ?? '—', mode: cad.mode, value: cad.value, unit: cad.unit }
      const bucket = c.detachment_id ? modByDet : modByClient
      const arr = bucket.get(key) ?? []
      arr.push(mo)
      bucket.set(key, arr)
    }
  }

  const detachments: AssignmentTargetView[] = (rows ?? []).filter((r: any) => r.detachment_id).map((r: any) => ({
    id: r.detachment_id, name: r.detachments?.name ?? '—',
    cadence: trackByDet.get(r.detachment_id) ?? null,
    moduleOverrides: modByDet.get(r.detachment_id) ?? [],
  }))
  const clients: AssignmentTargetView[] = (rows ?? []).filter((r: any) => r.client_id).map((r: any) => ({
    id: r.client_id, name: r.clients?.name ?? '—',
    cadence: trackByClient.get(r.client_id) ?? null,
    moduleOverrides: modByClient.get(r.client_id) ?? [],
  }))

  // Position targets: per-position distinct active-workforce holder counts.
  const positionKeys: string[] = (rows ?? []).filter((r: any) => r.position).map((r: any) => r.position as string)
  let positions: PositionTargetView[] = []
  if (positionKeys.length) {
    const { positionRank } = await import('@/lib/allowance/types')
    const { selectInChunksStrict } = await import('@/lib/supabase/chunked-in')
    const { EMPLOYEE_INACTIVE_STATUSES } = await import('@/lib/employee-statuses')
    const dsRes = await admin.from('detachment_supervisors')
      .select('employee_id, position').in('position', positionKeys)
    assertArrived(dsRes, 'detachment_supervisors')
    const { data: ds } = dsRes
    const holderIds = [...new Set(((ds ?? []) as { employee_id: string }[]).map((r) => r.employee_id))]
    const activeRows = holderIds.length
      ? await selectInChunksStrict<{ id: string }>(holderIds, (chunk) => admin
          .from('employees').select('id').in('id', chunk)
          .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`))
      : []
    const active = new Set(activeRows.map((e) => e.id))
    const byPosition = new Map<string, Set<string>>()
    for (const r of (ds ?? []) as { employee_id: string; position: string }[]) {
      if (!active.has(r.employee_id)) continue
      const set = byPosition.get(r.position) ?? new Set<string>()
      set.add(r.employee_id)
      byPosition.set(r.position, set)
    }
    positions = positionKeys
      .map((p) => ({ position: p, count: byPosition.get(p)?.size ?? 0 }))
      .sort((a, b) => positionRank(a.position) - positionRank(b.position))
  }

  const reachCount = await countGuardsReached(admin, {
    detachmentIds: detachments.map((d) => d.id),
    clientIds: clients.map((c) => c.id),
    positions: positionKeys,
  })
  const published = await admin.from('training_modules')
    .select('id', { count: 'exact', head: true })
    .eq('curriculum_id', curriculumId).eq('status', 'published').eq('is_required', true)
  assertArrived(published, 'training_modules')
  return { detachments, clients, positions, modules, reachCount, hasPublishedRequiredModule: (published.count ?? 0) > 0 }
}

/** All clients for the assignment multi-select (small table). */
export async function getAllClients(): Promise<{ id: string; name: string }[]> {
  const supabase = await createClient()
  const res = await (supabase as any).from('clients').select('id, name').order('name')
  assertArrived(res, 'clients')
  return (res.data ?? []) as { id: string; name: string }[]
}
