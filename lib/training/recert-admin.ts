// lib/training/recert-admin.ts
// SERVER-ONLY admin read-model for the LMS refresher surfaces (PR3): the HR
// dashboard "Refreshers" lens + the employee-profile recert chip. Reads the
// existing training_module_completions table (current cycle = superseded_at IS
// NULL, completed = completed_at NOT NULL) joined to the module interval +
// employee. Recert state is computed in JS via the pure helpers in recert.ts.
// Mirrors the proven query in lib/training/recert-sweep.ts. No migration.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks, selectInChunks } from '@/lib/supabase/chunked-in'
import { classifyRecertRow } from '@/lib/training/recert-classify'
import {
  summarizeRecert, summarizeCertifications, summarizeRecertDue, recertBadgesFor,
  type EmployeeRecertSummary, type CertificationInput, type RecertDueCounts, type RecertBadgeRow,
} from '@/lib/training/recert-summary'
import type { GuardCertificationRow } from '@/types/training'
import { EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import type { RecertState } from '@/types/training'
import { getRetroEnforcementImpact } from '@/lib/training/retro-admin'
import { loadCadenceContext, loadCadenceContextOrDefaults, hasCadenceOverrides, type CadenceOverrideRow } from '@/lib/training/cadence-context'
import type { CadenceSource } from '@/lib/training/cadence'
import { buildRecertAnalytics, recertRate, type RecertAnalytics } from '@/lib/training/recert-analytics'
import { getRefresherDueSoonDays, getRefresherDueSoonDaysStrict } from '@/lib/training/settings'

export interface RefresherDueRow {
  completionId: string
  employeeId: string
  fullName: string
  guardCode: string | null
  position: string | null
  employeeStatus: string
  detachmentId: string | null
  detachmentName: string | null
  clientId: string | null      // emp.detachments?.client_id ?? null
  clientName: string | null    // emp.detachments?.clients?.name ?? null
  moduleId: string
  moduleTitle: string
  curriculumId: string
  curriculumName: string | null // r.training_curricula?.name ?? null
  cycle: number
  completedAt: string
  dueAt: string
  recertState: RecertState // 'overdue' | 'due_soon' | 'up_to_date' (never 'none' here)
  cadenceSource: CadenceSource // 'module' | 'client' | 'detachment' — origin of the effective cadence
  retroEnforced: boolean
  wouldLock: boolean
  enforcement: string   // '' | 'Enforced' | 'Would lock' — precomputed for CSV (plain string key)
}

export interface LoadRefresherArgs {
  detachmentId?: string | null
  q?: string
  now?: Date
  /** Inject a Supabase client (defaults to the service-role admin client). */
  client?: SupabaseClient
  /** Which cohort to report on — `guards` (default) is the operational workforce,
   *  `office` is the head-office training-only records. Same disjoint split as
   *  the onboarding lens (lib/training/dashboard-state.ts matchesAudience), so an
   *  admin's expiring certificate never lands in the guard compliance list. */
  audience?: TrainingAudience
}

const STATE_ORDER: Record<RecertState, number> = { overdue: 0, due_soon: 1, up_to_date: 2, none: 3 }

/** All current, completed cycles on RECURRING modules for non-terminal guards,
 *  with recert state computed. Sorted overdue → due_soon → up_to_date, soonest due first.
 *  THROWS when the rows, the enforced curricula or the due-soon window do not load. */
export async function loadRefresherDueRows(args: LoadRefresherArgs = {}): Promise<RefresherDueRow[]> {
  const client = (args.client ?? createAdminClient()) as any
  const now = (args.now ?? new Date()).getTime()
  const widen = await hasCadenceOverrides(client)

  const [raw, enforcedRes, impact, dueSoonDays] = await Promise.all([
    fetchAllRows<any>(() => {
      let q = client
        .from('training_module_completions')
        .select(
          'id, employee_id, module_id, curriculum_id, cycle, completed_at, ' +
          'training_curricula(name), ' +
          'training_modules!inner(title, refresher_interval_value, refresher_interval_unit), ' +
          'employees!inner(full_name, guard_code, status, position, detachment_id, detachments!detachment_id(name, client_id, clients(name)))',
        )
        .is('superseded_at', null)
        .not('completed_at', 'is', null)
      // Scope to one detachment at the SQL layer when requested (profile mini-stat,
      // detachment-filtered lens) so we don't materialize the whole org first. Same
      // proven inner-embed filter pattern as loadCohortCompletions' .in() below.
      if (args.detachmentId) q = q.eq('employees.detachment_id', args.detachmentId)
      if (!widen) q = q.not('training_modules.refresher_interval_value', 'is', null)
      return q
    }),
    client.from('training_curricula').select('id').eq('retro_enforced', true).eq('active', true),
    getRetroEnforcementImpact(args.now),
    getRefresherDueSoonDaysStrict(client),
  ])
  // A failed read here would say "not enforced" for everybody.
  if (enforcedRes.error || enforcedRes.status === 0) throw new Error('The enforced curricula did not load', { cause: enforcedRes.error })
  const enforcedCurriculumIds = new Set<string>((enforcedRes.data ?? []).map((c: any) => c.id))
  const lockedIds = new Set<string>(impact.lockedGuards.map((g) => g.employeeId))

  const ctx = await loadCadenceContext(
    client,
    raw.map((r: any) => r.employee_id),
    raw.map((r: any) => r.curriculum_id),
  )

  const audience: TrainingAudience = args.audience ?? 'guards'
  let rows: RefresherDueRow[] = []
  for (const r of raw) {
    const emp = r.employees
    const mod = r.training_modules
    // Cohort filters + cadence + due date + state: the one pure classifier (also pinned against the SQL KPI function).
    const c = classifyRecertRow(r, ctx, now, dueSoonDays, audience)
    if (!c) continue
    const retroEnforced = enforcedCurriculumIds.has(r.curriculum_id)
    const wouldLock = lockedIds.has(r.employee_id)
    rows.push({
      completionId: r.id,
      employeeId: r.employee_id,
      fullName: emp.full_name ?? '—',
      guardCode: emp.guard_code ?? null,
      employeeStatus: emp.status ?? 'unknown',
      position: emp.position ?? null,
      detachmentId: emp.detachment_id ?? null,
      detachmentName: emp.detachments?.name ?? null,
      clientId: emp.detachments?.client_id ?? null,
      clientName: emp.detachments?.clients?.name ?? null,
      moduleId: r.module_id,
      moduleTitle: mod.title ?? 'a module',
      curriculumId: r.curriculum_id,
      curriculumName: r.training_curricula?.name ?? null,
      cycle: r.cycle,
      completedAt: r.completed_at,
      dueAt: c.dueAt,
      recertState: c.recertState,
      cadenceSource: c.cadenceSource,
      retroEnforced,
      wouldLock,
      enforcement: !retroEnforced ? '' : wouldLock ? 'Would lock' : 'Enforced',
    })
  }

  // (detachment scoping now applied at the SQL layer above)
  if (args.q && args.q.trim()) {
    const needle = args.q.trim().toLowerCase()
    rows = rows.filter(
      (r) => r.fullName.toLowerCase().includes(needle) || (r.guardCode ?? '').toLowerCase().includes(needle),
    )
  }
  rows.sort((a, b) => STATE_ORDER[a.recertState] - STATE_ORDER[b.recertState] || a.dueAt.localeCompare(b.dueAt))
  return rows
}

/** The dashboard card's headline KPIs: the same figures as loadRecertAnalytics(...).kpis, computed by ONE database call
 *  (public.training_recert_kpis, migration 20261220120000) instead of paging every completed cycle into Node. The SQL mirrors
 *  classifyRecertRow exactly and is pinned to it by the shared fixture (scripts/sql-arms/fixtures/recert-kpis-cases.json). The status
 *  lists are passed in so EMPLOYEE_INACTIVE_STATUSES / EMPLOYEE_TRAINING_ONLY_STATUSES stay the one definition. THROWS on a failed read:
 *  "couldn't read" must never render as "0 guards". The health-card loader turns a throw into "unavailable", so the log is the trace. */
export async function loadRecertKpis(
  args: { now?: Date; audience?: TrainingAudience } = {},
): Promise<RecertAnalytics['kpis']> {
  const client = createAdminClient() as any
  const now = args.now ?? new Date()
  const audience: TrainingAudience = args.audience ?? 'guards'
  const dueSoonDays = await getRefresherDueSoonDays(client)
  const { data, error, status } = await client.rpc('training_recert_kpis', {
    p_now: now.toISOString(),
    p_due_soon_days: dueSoonDays,
    p_office: audience === 'office',
    p_inactive_statuses: [...EMPLOYEE_INACTIVE_STATUSES],
    p_training_only_statuses: [...EMPLOYEE_TRAINING_ONLY_STATUSES],
  })
  if (error || status === 0) {
    console.error('[recert-kpis] rpc failed', { code: error?.code })
    throw new Error('Recert KPI read failed')
  }
  // A `returns table` function arrives as an array of rows; the aggregate always yields exactly one.
  const row = Array.isArray(data) ? data[0] : data
  const fields = [row?.total_guards, row?.compliant, row?.due_soon, row?.overdue, row?.modules_tracked]
  if (!fields.every((n) => Number.isInteger(n))) {
    console.error('[recert-kpis] rpc returned an unexpected shape')
    throw new Error('Recert KPI read returned an unexpected shape')
  }
  return {
    totalGuards: row.total_guards,
    compliant: row.compliant,
    dueSoon: row.due_soon,
    overdue: row.overdue,
    rate: recertRate(row.compliant, row.total_guards),
    modulesTracked: row.modules_tracked,
  }
}

/** Distinct-guard overdue/due-soon recert counts for the Expiring-Files cross-link
 *  stat. Reuses the cadence-aware loadRefresherDueRows (the only correct source —
 *  dueAt is resolver-computed per row, so no SQL COUNT on a stored due-date exists),
 *  scoped to an optional detachment. Pure tally via summarizeRecertDue. */
export async function countRecertsDue(
  args: { detachmentId?: string | null; employeeId?: string | null; audience?: TrainingAudience } = {},
): Promise<RecertDueCounts> {
  const rows = await loadRefresherDueRows({ detachmentId: args.detachmentId ?? null, audience: args.audience })
  return summarizeRecertDue(args.employeeId ? rows.filter((r) => r.employeeId === args.employeeId) : rows)
}

/** Point-in-time recert compliance analytics for the Analytics tab, the dashboard
 *  scorecard, and the detachment-profile mini-stat. ONE loadRefresherDueRows() call
 *  (already pages all rows + loads cadence context once), optionally pre-filtered to
 *  a cohort, then pure aggregation. RefresherDueRow structurally satisfies
 *  RecertAnalyticsRow (it carries clientId/clientName/curriculumName since Task 3). */
export async function loadRecertAnalytics(
  args: {
    now?: Date
    detachmentId?: string | null
    clientId?: string | null
    curriculumId?: string | null
    audience?: TrainingAudience
  } = {},
): Promise<RecertAnalytics> {
  // One `now` instant threaded to both the row classification and the aging math.
  const nowDate = args.now ?? new Date()
  const now = nowDate.getTime()
  // detachmentId is honored natively by loadRefresherDueRows (SQL/JS filter);
  // client + curriculum are filtered here over the additive row fields.
  let rows = await loadRefresherDueRows({ detachmentId: args.detachmentId ?? null, now: nowDate, audience: args.audience })
  if (args.clientId) rows = rows.filter((r) => r.clientId === args.clientId)
  if (args.curriculumId) rows = rows.filter((r) => r.curriculumId === args.curriculumId)
  return buildRecertAnalytics(rows, now)
}

/** Per-guard recert summary for the employee-profile chip. Reads ALL current
 *  completed cycles (recurring + non) so latestCertAt spans everything. */
export async function getEmployeeRecertSummary(
  employeeId: string,
  now = new Date(),
): Promise<EmployeeRecertSummary> {
  const admin = createAdminClient() as any
  const { data } = await admin
    .from('training_module_completions')
    // Plain (left) embed, NOT !inner: this summary must span ALL current
    // completed cycles for latestCertAt; the `?? null` fallback below handles a
    // non-recurring (or absent) module without dropping the completion row.
    .select('module_id, curriculum_id, completed_at, training_modules(refresher_interval_value, refresher_interval_unit)')
    .eq('employee_id', employeeId)
    .is('superseded_at', null)
    .not('completed_at', 'is', null)
  const ctx = await loadCadenceContextOrDefaults(admin, [employeeId], (data ?? []).map((r: any) => r.curriculum_id), 'employee-recert-summary')
  const rows = (data ?? []).map((r: any) => {
    const cadence = ctx.cadenceFor(employeeId, r.curriculum_id, r.module_id, {
      value: r.training_modules?.refresher_interval_value ?? null,
      unit: r.training_modules?.refresher_interval_unit ?? null,
    })
    return { completedAt: r.completed_at, intervalValue: cadence.value, intervalUnit: cadence.unit }
  })
  return summarizeRecert(rows, now.getTime(), await getRefresherDueSoonDays(admin))
}

/** Per-module certification rows for the employee-profile mini-section: the
 *  CURRENT completed cycle of each module (one row per module), with due date +
 *  recert state. Mirrors getGuardCertifications (app/dashboard/training/loader.ts)
 *  but admin-side, keyed by employeeId via the service-role client (the profile
 *  page is already admin-gated). Recurring + non-recurring modules both appear;
 *  non-recurring rows have dueAt=null / state 'none'. Sorted overdue-first. */
export async function getEmployeeCertifications(
  employeeId: string,
  now = new Date(),
): Promise<GuardCertificationRow[]> {
  const admin = createAdminClient() as any
  const { data } = await admin
    .from('training_module_completions')
    .select('module_id, curriculum_id, cycle, source, completed_at, training_modules(title, refresher_interval_value, refresher_interval_unit)')
    .eq('employee_id', employeeId)
    .is('superseded_at', null)
    .not('completed_at', 'is', null)
  const ctx = await loadCadenceContextOrDefaults(admin, [employeeId], (data ?? []).map((r: any) => r.curriculum_id), 'employee-certifications')
  const inputs: CertificationInput[] = (data ?? [])
    .filter((r: any) => r.training_modules)
    .map((r: any) => {
      const cadence = ctx.cadenceFor(employeeId, r.curriculum_id, r.module_id, {
        value: r.training_modules?.refresher_interval_value ?? null,
        unit: r.training_modules?.refresher_interval_unit ?? null,
      })
      return {
        moduleId: r.module_id,
        moduleTitle: r.training_modules?.title ?? 'a module',
        cycle: r.cycle,
        source: r.source,
        completedAt: r.completed_at,
        intervalValue: cadence.value,
        intervalUnit: cadence.unit,
      }
    })
  return summarizeCertifications(inputs, now.getTime(), await getRefresherDueSoonDays(admin))
}

/** Completed curricula for the employee-profile curriculum-certificate links
 *  (admin/service-role; the profile page is already admin-gated). */
export async function getEmployeeCurriculumCertifications(
  employeeId: string,
): Promise<{ curriculumId: string; name: string; completedAt: string }[]> {
  const admin = createAdminClient() as any
  const { data } = await admin
    .from('training_enrollments')
    .select('curriculum_id, completed_at, training_curricula!inner(name)')
    .eq('employee_id', employeeId)
    .eq('status', 'complete')
    .not('completed_at', 'is', null)
    .order('completed_at', { ascending: false })
  return ((data ?? []) as any[]).map((r) => ({
    curriculumId: r.curriculum_id,
    name: r.training_curricula?.name ?? 'Training curriculum',
    completedAt: r.completed_at,
  }))
}

/** Live, completed completions for the cohort of guards a (curriculum, target[, module]) reaches.
 *  Active-workforce only (excludes EMPLOYEE_INACTIVE_STATUSES). Used by the cadence preview.
 *  THROWS when a read does not load: a lost one would be counted as zero guards affected. */
export async function loadCohortCompletions(
  admin: any,
  opts: { curriculumId: string; moduleId?: string | null; detachmentId?: string | null; clientId?: string | null },
): Promise<{ employeeId: string; completedAt: string; moduleId: string; detachmentId: string | null }[]> {
  const detIds: string[] = []
  if (opts.detachmentId) {
    detIds.push(opts.detachmentId)
  } else if (opts.clientId) {
    const dets = await fetchAllRows<any>(() => admin.from('detachments').select('id').eq('client_id', opts.clientId))
    for (const d of dets) detIds.push(d.id)
  }
  if (detIds.length === 0) return []

  const rows = await selectAllInChunks<any>(detIds, (chunk) => {
    let q = admin.from('training_module_completions')
      .select('employee_id, module_id, completed_at, employees!inner(detachment_id, status)')
      .eq('curriculum_id', opts.curriculumId)
      .is('superseded_at', null)
      .not('completed_at', 'is', null)
      .in('employees.detachment_id', chunk)
      .not('employees.status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
    if (opts.moduleId) q = q.eq('module_id', opts.moduleId)
    return q
  })
  return rows
    .filter((r: any) => r.employee_id && r.completed_at)
    .map((r: any) => ({
      employeeId: r.employee_id, completedAt: r.completed_at, moduleId: r.module_id, detachmentId: r.employees?.detachment_id ?? null,
    }))
}

/** What the "clear this refresher setting" preview is counted from: the target's live completions (every module of the track, so a
 *  guard already overdue elsewhere in it is known), the module defaults, the override rows and the target's client.
 *  THROWS when a read does not load: a lost one would be shown as "no guard's due date changes". */
export async function loadCadenceClearCohort(
  admin: any,
  opts: { curriculumId: string; detachmentId?: string | null; clientId?: string | null },
) {
  const [completions, modules, overrides, targetDets] = await Promise.all([
    loadCohortCompletions(admin, opts),
    fetchAllRows<any>(() => admin.from('training_modules')
      .select('id, refresher_interval_value, refresher_interval_unit')
      .eq('curriculum_id', opts.curriculumId).order('position', { ascending: true })),
    fetchAllRows<CadenceOverrideRow & { id: string }>(() => admin.from('training_cadence_overrides')
      .select('id, curriculum_id, module_id, detachment_id, client_id, mode, refresher_interval_value, refresher_interval_unit')
      .eq('curriculum_id', opts.curriculumId)),
    opts.detachmentId
      ? fetchAllRows<any>(() => admin.from('detachments').select('client_id').eq('id', opts.detachmentId))
      : Promise.resolve([]),
  ])
  return {
    completions,
    modules: modules.map((m: any) => ({ id: m.id as string, value: m.refresher_interval_value ?? null, unit: m.refresher_interval_unit ?? null })),
    overrides,
    clientId: (opts.clientId ?? targetDets[0]?.client_id ?? null) as string | null,
  }
}

/** Per-guard worst badge state (overdue / due_soon / none) for a set of employee ids.
 *  Queries the current completed cycles, resolves per-guard cadence overrides, then
 *  delegates worst-state math to the pure recertBadgesFor helper. Non-recurring cycles
 *  (null effective interval) contribute no badge — pure helper handles it. A guard whose
 *  worst state is up_to_date or none is still keyed with 'none' so the caller can
 *  distinguish "checked, nothing" from "not checked". Empty input returns {} immediately. */
export async function getRecertBadgesForEmployees(
  employeeIds: string[],
  now = new Date(),
): Promise<Record<string, 'overdue' | 'due_soon' | 'none'>> {
  if (employeeIds.length === 0) return {}
  const admin = createAdminClient() as any
  const raw = await selectInChunks<any>(
    employeeIds,
    (chunk) =>
      admin
        .from('training_module_completions')
        .select(
          'employee_id, module_id, curriculum_id, completed_at, ' +
          'training_modules(refresher_interval_value, refresher_interval_unit)',
        )
        .in('employee_id', chunk)
        .is('superseded_at', null)
        .not('completed_at', 'is', null),
  )
  const curriculumIds = [...new Set((raw ?? []).map((r: any) => r.curriculum_id as string))]
  const ctx = await loadCadenceContext(admin, employeeIds, curriculumIds)
  const badgeRows: RecertBadgeRow[] = (raw ?? [])
    .filter((r: any) => r.employee_id && r.completed_at)
    .map((r: any) => {
      const mod = r.training_modules
      const cadence = ctx.cadenceFor(r.employee_id, r.curriculum_id, r.module_id, {
        value: mod?.refresher_interval_value ?? null,
        unit: mod?.refresher_interval_unit ?? null,
      })
      return {
        employeeId: r.employee_id,
        completedAt: r.completed_at,
        intervalValue: cadence.value,
        intervalUnit: cadence.unit,
      }
    })
  return recertBadgesFor(badgeRows, now.getTime(), await getRefresherDueSoonDays(admin))
}
