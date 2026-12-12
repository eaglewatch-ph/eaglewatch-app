// lib/training/cadence-context.ts
// SERVER batch loader for cadence overrides. Resolves, for a set of guards + curricula,
// each (guard, curriculum, module)'s effective cadence in TWO cheap fetches (no per-row
// round-trips): (1) override rows for the curricula, (2) guard->detachment->client map.
// The pure core buildCadenceContext is unit-tested without a DB.
import 'server-only'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import {
  resolveCadence, type ModuleDefaultCadence, type OverrideCandidate, type ResolvedCadence,
} from '@/lib/training/cadence'

export interface CadenceOverrideRow {
  curriculum_id: string
  module_id: string | null
  detachment_id: string | null
  client_id: string | null
  mode: 'interval' | 'never'
  refresher_interval_value: number | null
  refresher_interval_unit: 'months' | 'days' | null
}

export interface CadenceContext {
  cadenceFor(
    employeeId: string,
    curriculumId: string,
    moduleId: string,
    moduleDefault: ModuleDefaultCadence,
  ): ResolvedCadence
}

/** PURE: build the resolver over already-fetched maps. */
export function buildCadenceContext(
  overrides: CadenceOverrideRow[],
  detByEmp: Map<string, string | null>,
  clientByDet: Map<string, string | null>,
): CadenceContext {
  const byCurriculum = new Map<string, CadenceOverrideRow[]>()
  for (const o of overrides) {
    const arr = byCurriculum.get(o.curriculum_id) ?? []
    arr.push(o)
    byCurriculum.set(o.curriculum_id, arr)
  }
  return {
    cadenceFor(employeeId, curriculumId, moduleId, moduleDefault) {
      const detId = detByEmp.get(employeeId) ?? null
      const clientId = detId ? clientByDet.get(detId) ?? null : null
      const rows = byCurriculum.get(curriculumId) ?? []
      const candidates: OverrideCandidate[] = []
      for (const o of rows) {
        if (o.module_id !== null && o.module_id !== moduleId) continue
        const matchesDet = o.detachment_id !== null && o.detachment_id === detId
        const matchesClient = o.client_id !== null && o.client_id === clientId
        if (!matchesDet && !matchesClient) continue
        candidates.push({
          scope: o.module_id === null ? 'track' : 'module',
          target: matchesDet ? 'detachment' : 'client',
          mode: o.mode,
          value: o.refresher_interval_value,
          unit: o.refresher_interval_unit,
        })
      }
      return resolveCadence(moduleDefault, candidates)
    },
  }
}

/** IMPURE: fetch the two maps + override rows, then build the context. */
export async function loadCadenceContext(
  admin: any,
  employeeIds: string[],
  curriculumIds: string[],
): Promise<CadenceContext> {
  const empIds = [...new Set(employeeIds.filter(Boolean))]
  const currIds = [...new Set(curriculumIds.filter(Boolean))]

  const overrides: CadenceOverrideRow[] = currIds.length === 0 ? [] : await selectInChunksStrict<CadenceOverrideRow>(
    currIds,
    (chunk) => admin.from('training_cadence_overrides')
      .select('curriculum_id, module_id, detachment_id, client_id, mode, refresher_interval_value, refresher_interval_unit')
      .in('curriculum_id', chunk),
  )

  // Zero-override fast path (today's state): no override rows means every (guard, module) resolves
  // to its module default, so skip the employee/detachment lookups entirely.
  if (overrides.length === 0) return buildCadenceContext([], new Map(), new Map())

  const emps = empIds.length === 0 ? [] : await selectInChunksStrict<{ id: string; detachment_id: string | null }>(
    empIds,
    (chunk) => admin.from('employees').select('id, detachment_id').in('id', chunk),
  )
  const detByEmp = new Map<string, string | null>(emps.map((e) => [e.id, e.detachment_id ?? null]))

  const detIds = [...new Set(emps.map((e) => e.detachment_id).filter((x): x is string => Boolean(x)))]
  const dets = detIds.length === 0 ? [] : await selectInChunksStrict<{ id: string; client_id: string | null }>(
    detIds,
    (chunk) => admin.from('detachments').select('id, client_id').in('id', chunk),
  )
  const clientByDet = new Map<string, string | null>(dets.map((d) => [d.id, d.client_id ?? null]))

  return buildCadenceContext(overrides, detByEmp, clientByDet)
}

/** DISPLAY-surface variant of loadCadenceContext (#2351): a failed read logs and falls back to module-default
 *  cadence (exactly the zero-override fast path) so the page keeps rendering. Only for surfaces that show cadence; every
 *  cohort/sweep/certificate reader stays on the throwing loadCadenceContext. `where` names the caller in the log. */
export async function loadCadenceContextOrDefaults(
  admin: any,
  employeeIds: string[],
  curriculumIds: string[],
  where: string,
): Promise<CadenceContext> {
  try {
    return await loadCadenceContext(admin, employeeIds, curriculumIds)
  } catch (e) {
    console.error('[cadence-context] read failed; falling back to module-default cadence', { surface: where, error: e })
    return buildCadenceContext([], new Map(), new Map())
  }
}

/** The scan-widening gate: does ANY cadence override exist? False → cohort readers keep their tight
 *  "recurring modules only" SQL filter (today's behavior, zero regression). True → they drop the filter and
 *  resolve per row. THROWS on a failed read (error or status 0): "couldn't read" must never look like "no
 *  overrides", or the prefilter silently undercounts (#2314). Same contract as fetchAllRows. */
export async function hasCadenceOverrides(admin: any): Promise<boolean> {
  const { data, error, status } = await admin.from('training_cadence_overrides').select('curriculum_id').limit(1)
  if (error) throw new Error(error.message)
  if (status === 0) throw new Error('Request never reached the server')
  return (data ?? []).length > 0
}
