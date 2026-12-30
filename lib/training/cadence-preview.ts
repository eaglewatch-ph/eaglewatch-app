// Pure, EDGE-SAFE. Counts how a *proposed* cadence would land on a cohort's live completions.
// A guard is counted once per state, at their WORST state (overdue beats due_soon).
import type { CadenceSource, CadenceUnit, ModuleDefaultCadence, ResolvedCadence } from './cadence'
// Type-only (erased): that module is server-only, so the caller hands its resolver in.
import type { buildCadenceContext, CadenceOverrideRow } from './cadence-context'
import { effectiveDueAt, recertState, DUE_SOON_DAYS } from './recert'

export interface CohortCompletion {
  employeeId: string
  completedAt: string // ISO timestamp of the live completion
}

export interface CadenceImpact {
  affectedGuards: number
  dueNow: number
  overdueNow: number
}

/** proposed === null means a 'never' override (no recurrence): guards are affected but never due. */
export function summarizeCadenceImpact(
  completions: CohortCompletion[],
  proposed: { value: number; unit: CadenceUnit } | null,
  now: number,
  dueSoonDays: number = DUE_SOON_DAYS,
): CadenceImpact {
  const guards = new Set<string>()
  const dueGuards = new Set<string>()
  const overdueGuards = new Set<string>()
  for (const c of completions) {
    guards.add(c.employeeId)
    if (!proposed) continue
    const dueAt = effectiveDueAt(c.completedAt, proposed.value, proposed.unit)
    const state = recertState(dueAt, now, dueSoonDays)
    if (state === 'overdue') overdueGuards.add(c.employeeId)
    else if (state === 'due_soon') dueGuards.add(c.employeeId)
  }
  // A guard overdue on any module should not also be counted in dueNow.
  for (const g of overdueGuards) dueGuards.delete(g)
  return { affectedGuards: guards.size, dueNow: dueGuards.size, overdueNow: overdueGuards.size }
}

/** A rule that applies after a clear, and how many of the changed modules get it. value null = no refresher. */
export interface ResumedRule {
  value: number | null
  unit: CadenceUnit | null
  source: CadenceSource
  modules: number
}

export interface CadenceClearImpact extends CadenceImpact {
  resumes: ResumedRule[]
}

// A stand-in guard at the target itself: what it resolves to is the target's rule, known even when nobody has finished a module.
const TARGET_GUARD = 'target'
// The stand-in's detachment for a client target: no override row names it, so only the client's own rows reach it.
const NO_OWN_SETTING = 'no-own-setting'

/** What removing ONE override row (module_id, target) changes. A guard is affected only when a completion's effective cadence
 *  changes, and becomes due soon / overdue only when their worst state across the curriculum gets worse than it already was. */
export function summarizeCadenceClear({
  completions, modules, overrides, curriculumId, moduleId, detachmentId, clientId, buildContext, now, dueSoonDays,
}: {
  completions: (CohortCompletion & { moduleId: string; detachmentId: string | null })[]
  modules: (ModuleDefaultCadence & { id: string })[]
  overrides: CadenceOverrideRow[]
  curriculumId: string
  /** null = the track-level row. */
  moduleId: string | null
  /** The target detachment, or null when the target is the client. */
  detachmentId: string | null
  /** The target client, or the client of the target detachment. */
  clientId: string | null
  buildContext: typeof buildCadenceContext
  now: number
  dueSoonDays: number
}): CadenceClearImpact {
  const detByEmp = new Map<string, string | null>(completions.map((c) => [c.employeeId, c.detachmentId]))
  detByEmp.set(TARGET_GUARD, detachmentId ?? NO_OWN_SETTING)
  // Every detachment here is the target or one of the target client's, so they all have the same client.
  const clientByDet = new Map<string, string | null>()
  for (const det of detByEmp.values()) if (det) clientByDet.set(det, clientId)

  const remaining = overrides.filter((o) => !(o.module_id === moduleId
    && (detachmentId ? o.detachment_id === detachmentId : o.client_id === clientId)))
  const before = buildContext(overrides, detByEmp, clientByDet)
  const after = buildContext(remaining, detByEmp, clientByDet)
  const same = (a: ResolvedCadence, b: ResolvedCadence) => a.value === b.value && a.unit === b.unit

  const rank = (cadence: ResolvedCadence, completedAt: string) => {
    if (!cadence.value || !cadence.unit) return 0
    const state = recertState(effectiveDueAt(completedAt, cadence.value, cadence.unit), now, dueSoonDays)
    return state === 'overdue' ? 2 : state === 'due_soon' ? 1 : 0
  }

  const defaults = new Map(modules.map((m) => [m.id, { value: m.value, unit: m.unit }]))
  const affected = new Set<string>()
  const worstBefore = new Map<string, number>()
  const worstAfter = new Map<string, number>()
  for (const c of completions) {
    const moduleDefault = defaults.get(c.moduleId) ?? { value: null, unit: null }
    const was = before.cadenceFor(c.employeeId, curriculumId, c.moduleId, moduleDefault)
    const will = after.cadenceFor(c.employeeId, curriculumId, c.moduleId, moduleDefault)
    if (!same(was, will)) affected.add(c.employeeId)
    worstBefore.set(c.employeeId, Math.max(worstBefore.get(c.employeeId) ?? 0, rank(was, c.completedAt)))
    worstAfter.set(c.employeeId, Math.max(worstAfter.get(c.employeeId) ?? 0, rank(will, c.completedAt)))
  }
  let dueNow = 0
  let overdueNow = 0
  for (const g of affected) {
    const will = worstAfter.get(g) ?? 0
    if (will <= (worstBefore.get(g) ?? 0)) continue
    if (will === 2) overdueNow++
    else dueNow++
  }

  const resumes = new Map<string, ResumedRule>()
  for (const m of modules) {
    const was = before.cadenceFor(TARGET_GUARD, curriculumId, m.id, m)
    const will = after.cadenceFor(TARGET_GUARD, curriculumId, m.id, m)
    if (same(was, will)) continue
    const key = `${will.value}:${will.unit}:${will.source}`
    const rule = resumes.get(key) ?? { value: will.value, unit: will.unit, source: will.source, modules: 0 }
    rule.modules++
    resumes.set(key, rule)
  }
  return { affectedGuards: affected.size, dueNow, overdueNow, resumes: [...resumes.values()] }
}
