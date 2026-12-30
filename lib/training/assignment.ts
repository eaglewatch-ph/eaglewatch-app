// lib/training/assignment.ts
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { TrainingReadError, assertRead } from '@/lib/training/read-error'

export interface CurriculumAssignmentRow {
  curriculumId: string
  detachmentId: string | null
  clientId: string | null
  /** detachment_supervisors.position value this row targets (position axis) */
  position: string | null
}

export interface MatchAssignedInput {
  /** Ids that are always included regardless of assignments (e.g. default, show_to_all).
   *  Pushed in order given, then matched assignments appended. All deduped. */
  alwaysOnCurriculumIds: string[]
  detachmentId: string | null
  clientId: string | null
  /** distinct positions the employee holds across ALL detachments (roster is per-detachment) */
  positions: string[]
  assignments: CurriculumAssignmentRow[]
}

/**
 * Pure: the distinct curriculum ids a guard should see/enroll in —
 *   alwaysOn (in order) ⋃ detachment-targeted ⋃ client-targeted ⋃ position-targeted.
 * An assignment matches when its detachmentId === guard detachment, OR its
 * clientId === guard's detachment client, OR its position is one the guard
 * holds at any detachment. Order: always-on first (in given order), then
 * matched assignments in first-seen order. De-duplicated.
 */
export function matchAssignedCurricula(input: MatchAssignedInput): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (id: string | null) => {
    if (id && !seen.has(id)) { seen.add(id); out.push(id) }
  }
  for (const id of input.alwaysOnCurriculumIds) push(id)
  for (const a of input.assignments) {
    const matchesDet = a.detachmentId != null && a.detachmentId === input.detachmentId
    const matchesClient = a.clientId != null && a.clientId === input.clientId
    const matchesPosition = a.position != null && input.positions.includes(a.position)
    if (matchesDet || matchesClient || matchesPosition) push(a.curriculumId)
  }
  return out
}

// ── Server readers (admin = service-role client) ──────────────────────────────

/** Shared fetch: detachment → client → positions held → default curriculum id → active assignments. */
async function fetchAssignmentContext(admin: any, employeeId: string): Promise<{
  detachmentId: string | null
  clientId: string | null
  positions: string[]
  defaultCurriculumId: string | null
  assignments: CurriculumAssignmentRow[]
}> {
  // Default-curriculum + roster-position lookups are independent of the employee chain — run in parallel.
  const [empRes, defRes, posRes] = await Promise.all([
    admin.from('employees').select('detachment_id').eq('id', employeeId).maybeSingle(),
    admin.from('training_curricula').select('id').eq('is_default', true).eq('active', true).limit(1).maybeSingle(),
    admin.from('detachment_supervisors').select('position').eq('employee_id', employeeId),
  ])
  assertRead(empRes, 'employees')
  assertRead(defRes, 'training_curricula')
  assertRead(posRes, 'detachment_supervisors')
  const { data: emp } = empRes
  const { data: def } = defRes
  const { data: posRows } = posRes
  const detachmentId: string | null = emp?.detachment_id ?? null
  const defaultCurriculumId: string | null = def?.id ?? null
  const positions: string[] = [...new Set(
    ((posRows ?? []) as { position: string | null }[]).map((r) => r.position).filter(Boolean) as string[],
  )]

  let clientId: string | null = null
  if (detachmentId) {
    const detRes = await admin.from('detachments')
      .select('client_id').eq('id', detachmentId).maybeSingle()
    assertRead(detRes, 'detachments')
    clientId = detRes.data?.client_id ?? null
  }

  // Skip the assignment queries entirely when there is nothing to match against.
  if (!detachmentId && !clientId && positions.length === 0) {
    return { detachmentId, clientId, positions, defaultCurriculumId, assignments: [] }
  }

  // Scope to assignments that target this guard's detachment or client (mirrors getTracksForDetachment)
  // plus a separate query for positions held — position values contain spaces, which don't
  // fold safely into an .or() filter string, and .in() keeps them properly quoted.
  // The .eq('training_curricula.active', true) excludes inactive curricula in SQL;
  // !inner alone only requires the joined row to exist — it does not filter on column values.
  const SELECT = 'curriculum_id, detachment_id, client_id, position, training_curricula!inner(active)'
  const [scopedRes, positionRes] = await Promise.all([
    (detachmentId || clientId)
      ? admin.from('training_curriculum_assignments')
          .select(SELECT)
          .eq('training_curricula.active', true)
          .or(`detachment_id.eq.${detachmentId}${clientId ? `,client_id.eq.${clientId}` : ''}`)
      : Promise.resolve({ data: [] }),
    positions.length
      ? admin.from('training_curriculum_assignments')
          .select(SELECT)
          .eq('training_curricula.active', true)
          .in('position', positions)
      : Promise.resolve({ data: [] }),
  ])
  assertRead(scopedRes, 'training_curriculum_assignments')
  assertRead(positionRes, 'training_curriculum_assignments')
  const assignments: CurriculumAssignmentRow[] = [...(scopedRes.data ?? []), ...(positionRes.data ?? [])]
    .map((r: any) => ({ curriculumId: r.curriculum_id, detachmentId: r.detachment_id, clientId: r.client_id, position: r.position ?? null }))

  return { detachmentId, clientId, positions, defaultCurriculumId, assignments }
}

/** Enroll-set: default ⋃ detachment-targeted ⋃ client-targeted ⋃ position-targeted.
 *  Used for enrollment writes — a guard's actual obligations. */
export async function resolveEnrolledCurriculumIds(admin: any, employeeId: string): Promise<string[]> {
  const { detachmentId, clientId, positions, defaultCurriculumId, assignments } = await fetchAssignmentContext(admin, employeeId)
  const alwaysOnCurriculumIds = defaultCurriculumId ? [defaultCurriculumId] : []
  return matchAssignedCurricula({ alwaysOnCurriculumIds, detachmentId, clientId, positions, assignments })
}

/** Visible-set: default ⋃ show_to_all ⋃ detachment-targeted ⋃ client-targeted ⋃ position-targeted.
 *  Used for portal rendering — includes optional tracks the guard may explore. */
export async function resolveVisibleCurriculumIds(admin: any, employeeId: string): Promise<string[]> {
  const [ctx, showAllRes] = await Promise.all([
    fetchAssignmentContext(admin, employeeId),
    admin.from('training_curricula').select('id').eq('show_to_all', true).eq('active', true).order('name', { ascending: true }),
  ])
  assertRead(showAllRes, 'training_curricula')
  const { detachmentId, clientId, positions, defaultCurriculumId, assignments } = ctx
  const showAllIds: string[] = (showAllRes.data ?? []).map((r: any) => r.id)
  const alwaysOnCurriculumIds = [...(defaultCurriculumId ? [defaultCurriculumId] : []), ...showAllIds]
  return matchAssignedCurricula({ alwaysOnCurriculumIds, detachmentId, clientId, positions, assignments })
}

export interface DetachmentTrack {
  curriculumId: string
  name: string
  appliesTo: string
  active: boolean
  isDefault: boolean
  /** how this track reaches the detachment */
  via: 'direct' | 'client'
  cadence: { mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null; source: 'detachment' | 'client' } | null
}

/** Read-only: the curricula targeting a detachment directly OR via its client.
 *  Used by the detachment-profile "Assigned training tracks" section. */
export async function getTracksForDetachment(admin: any, detachmentId: string): Promise<DetachmentTrack[]> {
  const { data: det } = await admin.from('detachments')
    .select('client_id').eq('id', detachmentId).maybeSingle()
  const clientId: string | null = det?.client_id ?? null

  const [{ data: rows }, { data: covRows }] = await Promise.all([
    admin.from('training_curriculum_assignments')
      .select('curriculum_id, detachment_id, client_id, training_curricula!inner(id, name, applies_to, active, is_default)')
      .or(`detachment_id.eq.${detachmentId}${clientId ? `,client_id.eq.${clientId}` : ''}`),
    admin.from('training_cadence_overrides')
      .select('curriculum_id, detachment_id, client_id, mode, refresher_interval_value, refresher_interval_unit')
      .is('module_id', null)
      .or(`detachment_id.eq.${detachmentId}${clientId ? `,client_id.eq.${clientId}` : ''}`),
  ])

  const cadByCurr = new Map<string, { mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null; source: 'detachment' | 'client' }>()
  for (const c of (covRows ?? []) as any[]) {
    const source: 'detachment' | 'client' = c.detachment_id === detachmentId ? 'detachment' : 'client'
    const existing = cadByCurr.get(c.curriculum_id)
    if (!existing || (existing.source === 'client' && source === 'detachment')) {
      cadByCurr.set(c.curriculum_id, { mode: c.mode, value: c.refresher_interval_value ?? null, unit: c.refresher_interval_unit ?? null, source })
    }
  }

  const byCurriculum = new Map<string, DetachmentTrack>()
  for (const r of (rows ?? [])) {
    const c = r.training_curricula
    if (!c) continue
    const via: 'direct' | 'client' = r.detachment_id === detachmentId ? 'direct' : 'client'
    const existing = byCurriculum.get(c.id)
    // Prefer 'direct' provenance when a curriculum targets both.
    if (!existing || (existing.via === 'client' && via === 'direct')) {
      byCurriculum.set(c.id, {
        curriculumId: c.id, name: c.name, appliesTo: c.applies_to,
        active: c.active, isDefault: c.is_default, via,
        cadence: cadByCurr.get(c.id) ?? null,
      })
    }
  }
  return [...byCurriculum.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export interface ClientTrack {
  curriculumId: string
  name: string
  active: boolean
  isDefault: boolean
  /** the client-level track override (module_id null), mode-aware; null = module defaults */
  cadence: { mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null } | null
  /** true when at least one of the client's detachments carries its own override */
  hasDetachmentOverrides: boolean
  /** true when a per-module override exists at the client level */
  hasModuleOverrides: boolean
}

/** Read-only rollup of the curricula assigned to a client (directly), with the client-level
 *  cadence + flags for finer overrides. Used by the client-profile "Training cadences" rollup. */
export async function getTracksForClient(admin: any, clientId: string): Promise<ClientTrack[]> {
  const [{ data: dets }, { data: rows }] = await Promise.all([
    admin.from('detachments').select('id').eq('client_id', clientId),
    admin.from('training_curriculum_assignments')
      .select('curriculum_id, training_curricula!inner(id, name, active, is_default)')
      .eq('client_id', clientId),
  ])
  const detIds: string[] = (dets ?? []).map((d: any) => d.id)

  const currIds = [...new Set((rows ?? []).map((r: any) => r.curriculum_id))] as string[]
  let overrides: any[] = []
  if (currIds.length) {
    const { data: ov } = await admin.from('training_cadence_overrides')
      .select('curriculum_id, module_id, detachment_id, client_id, mode, refresher_interval_value, refresher_interval_unit')
      .in('curriculum_id', currIds)
    overrides = (ov ?? []).filter((o: any) => o.client_id === clientId || (o.detachment_id && detIds.includes(o.detachment_id)))
  }

  const clientTrackCad = new Map<string, { mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null }>()
  const detOverride = new Set<string>()
  const clientModuleOverride = new Set<string>()
  for (const o of overrides) {
    if (o.client_id === clientId && o.module_id === null) {
      clientTrackCad.set(o.curriculum_id, { mode: o.mode, value: o.refresher_interval_value ?? null, unit: o.refresher_interval_unit ?? null })
    } else if (o.client_id === clientId && o.module_id !== null) {
      clientModuleOverride.add(o.curriculum_id)
    } else if (o.detachment_id && detIds.includes(o.detachment_id)) {
      detOverride.add(o.curriculum_id)
    }
  }

  const out: ClientTrack[] = []
  const seen = new Set<string>()
  for (const r of (rows ?? [])) {
    const c = r.training_curricula
    if (!c || seen.has(c.id)) continue
    seen.add(c.id)
    out.push({
      curriculumId: c.id, name: c.name, active: c.active, isDefault: c.is_default,
      cadence: clientTrackCad.get(c.id) ?? null,
      hasDetachmentOverrides: detOverride.has(c.id),
      hasModuleOverrides: clientModuleOverride.has(c.id),
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** Every active curriculum id (admins see/enroll in ALL trainings, not just
 *  their assigned set). Order is irrelevant here — callers re-sort default-first. */
export async function resolveAdminCurriculumIds(admin: any): Promise<string[]> {
  const res = await admin.from('training_curricula')
    .select('id').eq('active', true)
  assertRead(res, 'training_curricula')
  return ((res.data ?? []) as { id: string }[]).map((r) => r.id)
}

/** Count DISTINCT active-workforce employees a target set reaches: guards whose
 *  detachment is in `detachmentIds` OR whose detachment's client is in `clientIds`,
 *  ⋃ employees holding any of `positions` at any detachment (roster rows are
 *  per-detachment, so always dedupe by employee id). */
export async function countGuardsReached(
  admin: any,
  target: { detachmentIds: string[]; clientIds: string[]; positions: string[] },
): Promise<number> {
  const reached = new Set<string>()
  const notInactive = `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`

  const detSet = new Set<string>(target.detachmentIds)
  if (target.clientIds.length) {
    const detRes = await admin.from('detachments')
      // wide-scope-ok: the clients explicitly chosen for this assignment target
      .select('id').in('client_id', target.clientIds)
    assertRead(detRes, 'detachments')
    if (detRes.status === 0) throw new TrainingReadError('detachments')
    for (const d of (detRes.data ?? [])) detSet.add(d.id)
  }
  if (detSet.size > 0) {
    const emps = await selectInChunksStrict<{ id: string }>([...detSet], (chunk) => admin
      .from('employees').select('id')
      .in('detachment_id', chunk)
      .not('status', 'in', notInactive))
    for (const e of emps) reached.add(e.id)
  }

  if (target.positions.length) {
    const posRes = await admin.from('detachment_supervisors')
      .select('employee_id').in('position', target.positions)
    assertRead(posRes, 'detachment_supervisors')
    if (posRes.status === 0) throw new TrainingReadError('detachment_supervisors')
    const { data: posRows } = posRes
    const holderIds = [...new Set(((posRows ?? []) as { employee_id: string }[]).map((r) => r.employee_id))]
    if (holderIds.length) {
      const emps = await selectInChunksStrict<{ id: string }>(holderIds, (chunk) => admin
        .from('employees').select('id')
        .in('id', chunk)
        .not('status', 'in', notInactive))
      for (const e of emps) reached.add(e.id)
    }
  }

  return reached.size
}
