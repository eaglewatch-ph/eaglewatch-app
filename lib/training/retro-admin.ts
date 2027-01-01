// lib/training/retro-admin.ts
// SERVER-ONLY admin read-model for retro enforcement: the settings-card impact
// counts + named dry-run ("who would lock"). Runs the SAME pure evaluateRetroGate
// per guard so the preview can never disagree with the live middleware gate.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { getTrainingDashboardSettings, getTrainingDashboardSettingsStrict, type TrainingDashboardSettings } from '@/lib/training/settings'
import {
  evaluateRetroGate, type RetroCurriculumFact,
  summarizeAssignmentWarning, type AssignmentTrainingWarning,
} from '@/lib/training/retro-gate'
import { matchesAudience } from '@/lib/training/dashboard-state'
import { EMPLOYEE_INACTIVE_STATUSES, PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'

export interface RetroGuardEval {
  employeeId: string
  fullName: string
  guardCode: string | null
  detachmentName: string | null
  locked: boolean
  withinGrace: boolean
  reason: 'incomplete' | 'overdue' | null
  curriculumName: string | null
  graceEndsAt: string | null
}
export interface RetroImpact {
  mode: 'off' | 'soft' | 'hard'
  graceDays: number
  scheduledHardAt: string | null
  enforcedCount: number
  locked: number
  withinGrace: number
  compliant: number
  lockedGuards: RetroGuardEval[]   // EVERY locked guard; a page that lists names caps its own copy
}

/** PURE: bucket per-guard evaluations. */
export function aggregateRetroImpact(evals: RetroGuardEval[]): Omit<RetroImpact, 'mode' | 'graceDays' | 'scheduledHardAt' | 'enforcedCount'> {
  let locked = 0, withinGrace = 0, compliant = 0
  const lockedGuards: RetroGuardEval[] = []
  for (const e of evals) {
    if (e.locked) { locked++; lockedGuards.push(e) }
    else if (e.withinGrace) withinGrace++
    else compliant++
  }
  return { locked, withinGrace, compliant, lockedGuards }
}

/** List the active curricula for the settings checklist. THROWS when the list does not load. */
export async function getRetroCurricula(): Promise<{ id: string; name: string; isDefault: boolean; retroEnforced: boolean }[]> {
  const admin = createAdminClient() as any
  const { data, error, status } = await admin
    .from('training_curricula')
    .select('id, name, is_default, retro_enforced, active')
    .eq('active', true)
    .order('is_default', { ascending: false })
    .order('name', { ascending: true })
  // An error-less status 0 reply is a network failure, not an empty list.
  if (error || status === 0) throw new Error('The curricula did not load', { cause: error })
  return (data ?? []).map((c: any) => ({ id: c.id, name: c.name, isDefault: !!c.is_default, retroEnforced: !!c.retro_enforced }))
}

/** `notYetEnforced` marks the facts of the curriculum a preview asked for that is not enforced under the saved settings. */
export interface EnforcedGuardFacts {
  employeeId: string
  emp: { employee_type: string | null; full_name?: string; guard_code?: string | null; status?: string | null; detachment_id?: string | null; user_id?: string | null; linked_user_ids?: string[] | null; detachments?: { name?: string } | null }
  facts: (RetroCurriculumFact & { notYetEnforced?: true })[]
}

/** What a switch to hard is judged on: the ids of the curricula enforced now, every exemption, and the refresher rules of
 *  the modules the gate looks at. The guards are counted on exactly this, and `training_switch_retro_hard` compares it. */
export interface RetroSwitchBasis {
  curriculumIds: string[]
  exemptions: { id: string; curriculum_id: string; detachment_id: string }[]
  modules: { id: string; curriculum_id: string; refresher_interval_value: number; refresher_interval_unit: string }[]
}

/** Shared loader: enrolled non-terminal guards on enforced (non-exempt) curricula, with
 *  their current completed cycles, grouped into RetroCurriculumFact[] per guard. Pass
 *  `employeeIds` to scope the enrollment fetch to those guards (chunked `.in()`) instead
 *  of pulling the whole enforced cohort. `extraCurriculumId` also loads one active curriculum that is not enforced yet.
 *  With `basis`, its curricula, exemptions and intervals decide instead of the live flags and rows.
 *  THROWS when any of its reads does not load: a lost exemptions read would
 *  count exempt sites as not exempt, and lost completions would read as nothing overdue. */
export async function loadEnforcedGuardFacts(employeeIds?: string[], extraCurriculumId?: string, basis?: RetroSwitchBasis): Promise<EnforcedGuardFacts[]> {
  if (basis && basis.curriculumIds.length === 0) return []
  const admin = createAdminClient() as any

  const SEL =
    'employee_id, status, assigned_at, curriculum_id, ' +
    'training_curricula!inner(id, name, retro_enforced, active), ' +
    'employees!inner(full_name, guard_code, employee_type, status, detachment_id, user_id, linked_user_ids, detachments!detachment_id(name))'
  const base = () => {
    const rows = admin.from('training_enrollments').select(SEL)
    const curricula = basis
      ? rows.in('curriculum_id', basis.curriculumIds)
      : (extraCurriculumId
        ? rows.or(`retro_enforced.eq.true,id.eq.${extraCurriculumId}`, { referencedTable: 'training_curricula' })
        : rows.eq('training_curricula.retro_enforced', true)
      ).eq('training_curricula.active', true)
    return curricula
      // Permanently-out guards are dropped below anyway; dropping them in the query keeps their rows off the
      // wire. A NULL status is KEPT (the JS test below keeps it), hence the explicit is.null arm.
      .or(`status.is.null,status.not.in.${PERMANENT_OUT_STATUS_IN_LIST}`, { referencedTable: 'employees' })
  }
  const enrollments = employeeIds
    ? await selectAllInChunks<any>(employeeIds, (chunk) => base().in('employee_id', chunk))
    : await fetchAllRows<any>(() => base())
  if (enrollments.length === 0) return []

  const exRows = basis?.exemptions
    ?? await fetchAllRows<any>(() => admin.from('training_retro_exemptions').select('curriculum_id, detachment_id'))
  const exempt = new Set<string>(exRows.map((x: any) => `${x.curriculum_id}:${x.detachment_id}`))

  const empIds = Array.from(new Set(enrollments.map((e: any) => e.employee_id)))
  // With a basis, its modules are chosen by id below: their ids would not all fit in the request beside the guards'.
  // The live module row must not decide: a module moved out of its curriculum and back would be left uncounted.
  const basisModules = basis && new Map(basis.modules.filter((m) => basis.curriculumIds.includes(m.curriculum_id)).map((m) => [m.id, m]))
  const completions = basisModules?.size === 0 ? [] : await selectAllInChunks<any>(empIds, (chunk) => {
    const rows = admin
      .from('training_module_completions')
      .select('employee_id, module_id, completed_at, training_modules!inner(curriculum_id, is_required, status, refresher_interval_value, refresher_interval_unit)')
      .in('employee_id', chunk)
      .is('superseded_at', null)
      .not('completed_at', 'is', null)
    return basis
      ? rows
      : rows
        .eq('training_modules.is_required', true)
        .eq('training_modules.status', 'published')
        .not('training_modules.refresher_interval_value', 'is', null)
  })
  const modsByKey = new Map<string, { completedAt: string; intervalValue: number; intervalUnit: 'months' | 'days' }[]>()
  for (const c of completions) {
    const m = basisModules ? basisModules.get(c.module_id) : c.training_modules
    const unit = m?.refresher_interval_unit
    if (unit !== 'months' && unit !== 'days') continue
    const key = `${c.employee_id}:${m.curriculum_id}`
    const arr = modsByKey.get(key) ?? []
    arr.push({ completedAt: c.completed_at, intervalValue: m.refresher_interval_value, intervalUnit: unit })
    modsByKey.set(key, arr)
  }

  const terminal = new Set<string>(EMPLOYEE_INACTIVE_STATUSES as readonly string[])
  const byEmp = new Map<string, EnforcedGuardFacts>()
  for (const e of enrollments) {
    const emp = e.employees
    if (!emp || terminal.has(emp.status ?? '') || !matchesAudience(emp.status ?? 'unknown', 'guards')) continue
    if (exempt.has(`${e.curriculum_id}:${emp.detachment_id}`)) continue
    const entry: EnforcedGuardFacts = byEmp.get(e.employee_id) ?? { employeeId: e.employee_id, emp, facts: [] }
    entry.facts.push({
      curriculumId: e.curriculum_id,
      curriculumName: e.training_curricula?.name ?? '',
      enrollmentComplete: e.status === 'complete',
      enrollmentAssignedAt: e.assigned_at ?? null,
      modules: modsByKey.get(`${e.employee_id}:${e.curriculum_id}`) ?? [],
      ...(extraCurriculumId && !e.training_curricula?.retro_enforced ? { notYetEnforced: true as const } : {}),
    })
    byEmp.set(e.employee_id, entry)
  }
  return Array.from(byEmp.values()).filter((g) => g.facts.length > 0)
}

/** Build per-guard evaluations across enforced (non-exempt) curricula and aggregate.
 *  Evaluates with mode='hard' for the bucket math so the dry-run answers "who WOULD lock". */
export async function getRetroEnforcementImpact(now = new Date()): Promise<RetroImpact> {
  const admin = createAdminClient() as any
  const settings = await getTrainingDashboardSettingsStrict(admin)
  const mode = settings.retroEnforcementMode
  const graceDays = settings.retroGraceDays

  const scheduledHardAt = settings.retroScheduledHardAt

  const guards = await loadEnforcedGuardFacts()
  if (guards.length === 0) {
    return { mode, graceDays, scheduledHardAt, enforcedCount: 0, locked: 0, withinGrace: 0, compliant: 0, lockedGuards: [] }
  }

  const nowMs = now.getTime()
  // enforcedCount = distinct enforced curricula that have ≥1 active, non-exempt enrolled guard
  // (counts only curricula actually in play; matches the per-guard facts the buckets are built from).
  const enforcedCurriculumIds = new Set<string>()
  const evals: RetroGuardEval[] = []
  for (const { employeeId, emp, facts } of guards) {
    facts.forEach((f) => enforcedCurriculumIds.add(f.curriculumId))
    const d = evaluateRetroGate({ mode: 'hard', employeeType: emp.employee_type, employeeStatus: emp.status ?? null, graceDays, enforced: facts, now: nowMs })
    evals.push({
      employeeId, fullName: emp.full_name ?? '—', guardCode: emp.guard_code ?? null,
      detachmentName: emp.detachments?.name ?? null,
      locked: d.locked, withinGrace: !d.locked && d.showBanner && d.compliant === false,
      reason: d.reason, curriculumName: d.curriculumName, graceEndsAt: d.graceEndsAt,
    })
  }
  return { mode, graceDays, scheduledHardAt, enforcedCount: enforcedCurriculumIds.size, ...aggregateRetroImpact(evals) }
}

export type RetroLockChange = { enforceCurriculumId: string } | { graceDays: number } | { switchToHard: RetroSwitchBasis }

/** How many guards hard mode locks once `change` is saved (`locked`), and how many of those are not locked under the
 *  saved settings (`newlyLocked`; for a switch to hard that is all of them unless the saved mode is hard already).
 *  `saved` is the caller's own read of the mode and grace, the one the write is compared with: they are not read again.
 *  One load, judged by the live gate's evaluator. THROWS when a read does not load. */
export async function getRetroLockPreview(
  change: RetroLockChange, saved: Pick<TrainingDashboardSettings, 'retroEnforcementMode' | 'retroGraceDays'>, now = new Date(),
): Promise<{ locked: number; newlyLocked: number }> {
  const { retroEnforcementMode: savedMode, retroGraceDays: savedGrace } = saved
  const nextGrace = 'graceDays' in change ? change.graceDays : savedGrace
  const guards = await loadEnforcedGuardFacts(
    undefined, 'enforceCurriculumId' in change ? change.enforceCurriculumId : undefined, 'switchToHard' in change ? change.switchToHard : undefined)
  const nowMs = now.getTime()
  let locked = 0, newlyLocked = 0
  for (const { emp, facts } of guards) {
    const locks = (graceDays: number, enforced: RetroCurriculumFact[]) =>
      evaluateRetroGate({ mode: 'hard', employeeType: emp.employee_type, employeeStatus: emp.status ?? null, graceDays, enforced, now: nowMs }).locked
    if (!locks(nextGrace, facts)) continue
    locked++
    const lockedNow = 'switchToHard' in change ? savedMode === 'hard' : locks(savedGrace, facts.filter((f) => !f.notYetEnforced))
    if (!lockedNow) newlyLocked++
  }
  return { locked, newlyLocked }
}

/** Reads the basis of a switch to hard. The database refuses the switch when, by then, another curriculum is enforced, one
 *  of these exemptions is gone or a module has another interval. THROWS when a read does not load. */
export async function getRetroSwitchBasis(): Promise<RetroSwitchBasis> {
  const admin = createAdminClient() as any
  const curricula = await getRetroCurricula()
  const exemptions = await fetchAllRows<RetroSwitchBasis['exemptions'][number]>(() => admin
    .from('training_retro_exemptions').select('id, curriculum_id, detachment_id'))
  // the modules training_gate_inputs looks at
  const modules = await fetchAllRows<RetroSwitchBasis['modules'][number]>(() => admin
    .from('training_modules')
    .select('id, curriculum_id, refresher_interval_value, refresher_interval_unit')
    .eq('is_required', true)
    .eq('status', 'published')
    .not('refresher_interval_value', 'is', null))
  return { curriculumIds: curricula.filter((c) => c.retroEnforced).map((c) => c.id), exemptions, modules }
}

export interface RetroExemptionRow {
  id: string
  curriculumId: string
  curriculumName: string
  detachmentId: string
  detachmentName: string | null
  reason: string | null
  createdAt: string
}
export async function getRetroExemptions(): Promise<RetroExemptionRow[]> {
  const admin = createAdminClient() as any
  const data = await fetchAllRows<any>(() => admin
    .from('training_retro_exemptions')
    .select('id, curriculum_id, detachment_id, reason, created_at, training_curricula!curriculum_id(name), detachments!detachment_id(name)')
    .order('created_at', { ascending: false }))
  return data.map((x: any) => ({
    id: x.id, curriculumId: x.curriculum_id, curriculumName: x.training_curricula?.name ?? '—',
    detachmentId: x.detachment_id, detachmentName: x.detachments?.name ?? null,
    reason: x.reason ?? null, createdAt: x.created_at,
  }))
}

// --- assignment-time advisory check (spec: training-assignment-gate) ---
// Map of employeeId → warning for the given guards, using LIVE mode/grace.
// mode 'off' short-circuits before any facts query. Guards with no enforced
// enrollment (or compliant) are simply absent from the map.
export async function getAssignmentTrainingWarnings(
  employeeIds: string[],
  now = new Date(),
): Promise<Map<string, AssignmentTrainingWarning>> {
  const out = new Map<string, AssignmentTrainingWarning>()
  // Dedupe here, not just in the callers — this is a shared building block and a
  // repeated id only buys redundant chunk work.
  const ids = Array.from(new Set(employeeIds.filter(Boolean)))
  if (ids.length === 0) return out
  const admin = createAdminClient() as any
  const settings = await getTrainingDashboardSettings(admin)
  if (settings.retroEnforcementMode === 'off') return out
  const guards = await loadEnforcedGuardFacts(ids)
  const nowMs = now.getTime()
  for (const { employeeId, emp, facts } of guards) {
    const d = evaluateRetroGate({
      mode: settings.retroEnforcementMode,
      employeeType: emp.employee_type,
      employeeStatus: emp.status ?? null,
      graceDays: settings.retroGraceDays,
      enforced: facts,
      now: nowMs,
    })
    const w = summarizeAssignmentWarning(d, settings.retroEnforcementMode, nowMs)
    if (w) out.set(employeeId, w)
  }
  return out
}
