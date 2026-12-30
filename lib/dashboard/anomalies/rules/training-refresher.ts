// lib/dashboard/anomalies/rules/training-refresher.ts
// Anomaly: guards whose recurring training certification has lapsed (overdue).
// Scopes to active detachments + non-terminal guards. NOT time-gated: unlike
// silent/understaffed (which detect "expected activity missing right now" and
// would false-red early morning), a lapsed certification is a persistent fact —
// equally true at 3am or 3pm — so it surfaces 24/7.
// Reads the existing training_module_completions; reuses the pure recert helpers.
import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { overdueGuardSummaries, type OverdueRowInput } from '@/lib/training/recert-summary'
import { getRetroEnforcementImpact } from '@/lib/training/retro-admin'
import { loadCadenceContext, hasCadenceOverrides } from '@/lib/training/cadence-context'
import { fetchAllRows, fetchAllRowsConcurrent } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { EMPLOYEE_INACTIVE_STATUSES, PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { readDetachmentsIdNameStatus } from '../shared-reads'

const KEY = 'training-refresher'
const LABEL = 'Guards overdue for a refresher'
// Drill into the recert-compliance Analytics tab (PR7c §F) — a superset of the
// old flat list: KPIs, overdue aging, and cohort breakdowns whose bands/rows
// deep-link on into the (scoped) Refreshers lens for the guard-level list + CSV.
// The dedicated /anomalies/training-refresher list page stays in place (still
// directly reachable); this only repoints the anomaly card's drill affordance.
const DRILL = '/dashboard/admin/training/analytics'

/** Raw mapped row carrying employee `status` for the active/non-terminal filter,
 *  before it is narrowed to the pure `OverdueRowInput` the helper consumes. */
type RefresherInput = OverdueRowInput & { status?: string }

type ModuleRow = { id: string; refresher_interval_value: number | null; refresher_interval_unit: 'months' | 'days' | null }
type GuardRow = { id: string; full_name: string | null; status: string | null; detachment_id: string | null }
type CompletionRow = { id: string; employee_id: string; curriculum_id: string; module_id: string; completed_at: string }

const DAY_MS = 24 * 60 * 60 * 1000

/** ISO instant such that every cycle with `now > completedAt + interval` (recertState 'overdue', see
 *  lib/training/recert.ts) has completedAt strictly before it. Deliberately a SUPERSET bound (padded 3 days
 *  to absorb calendar-month rollover and the clock moving between this read and the exact JS test). */
export function lapseCutoffIso(nowMs: number, value: number, unit: 'months' | 'days'): string {
  const PAD_MS = 3 * DAY_MS
  if (unit === 'days') return new Date(nowMs - value * DAY_MS + PAD_MS).toISOString()
  const d = new Date(nowMs)
  // date-math-ok: shifts a timestamp instant by calendar months (mirror of effectiveDueAt), not a YYYY-MM-DD day
  d.setUTCMonth(d.getUTCMonth() - value)
  return new Date(d.getTime() + PAD_MS).toISOString()
}

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: 'deployment',
  count: 0, severity: 'ok', items: [], drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

function fmtDay(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
  })
}

export const trainingRefresherRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: 'deployment',

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase } = ctx
    // No time-gate — an overdue certification is a persistent fact (see header).

    // Active detachments only — a lapsed cert at a terminated site is noise.
    // The override gate (a 1-row probe) rides along with that read; its failure is judged below, after the
    // empty-detachments exit, so a failed probe still reports exactly what it did when it ran afterwards.
    const widenP: Promise<boolean> = hasCadenceOverrides(supabase as any)
    widenP.catch(() => {}) // observed below; this stops an early return from leaving it unhandled
    const { data: allDets, error: detErr } = await readDetachmentsIdNameStatus(supabase as any)
    if (detErr) return UNAVAILABLE
    const activeStatuses = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
    const activeIds = new Set<string>(
      (allDets ?? []).filter((d) => !!d.status && activeStatuses.has(d.status)).map((d) => d.id),
    )
    if (activeIds.size === 0) return EMPTY_OK

    // Retro-enforcement impact is only used on the overdue-guards path, but it is the slowest read of the
    // rule, so start it now and await it later. The no-op catch is on a DERIVED promise: it only keeps an unused
    // speculative rejection from being unhandled; the await below handles its own.
    const impactP = getRetroEnforcementImpact()
    impactP.catch(() => {})

    // Current, completed cycles on recurring modules + guard name/status/detachment.
    // The modules and the guard map are read ONCE (not embedded on every completion row), and the
    // permanently-out guards are dropped in the guard-map query. Page through ALL rows (fetchAllRows) —
    // when overrides exist the scan is widened to every completed module, which can exceed PostgREST's
    // 1000-row cap; a single .select() would silently undercount overdue guards. On any query error,
    // degrade to UNAVAILABLE rather than report a wrong (partial) count.
    const nowMs = Date.now()
    let raw: CompletionRow[]
    let moduleById: Map<string, ModuleRow>
    let guardById: Map<string, GuardRow>
    try {
      // A failed gate read must degrade to UNAVAILABLE, never read as "no overrides" (#2314).
      const widen = await widenP
      const modulesP = fetchAllRows<ModuleRow>(() => {
        const q = (supabase as any)
          .from('training_modules')
          .select('id, refresher_interval_value, refresher_interval_unit')
        return widen ? q : q.not('refresher_interval_value', 'is', null)
      })
      // Exactly the guards the final filter below can keep: non-terminal status at an active detachment.
      const empsP = selectAllInChunks<GuardRow>([...activeIds], (chunk) =>
        (supabase as any)
          .from('employees')
          .select('id, full_name, status, detachment_id')
          .in('detachment_id', chunk)
          .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST),
      )
      // The completions read starts as soon as it can (widened: needs nothing; else: once the modules are
      // known) instead of waiting for the slow employees read.
      const rawP: Promise<CompletionRow[]> = widen
        ? fetchAllRowsConcurrent<CompletionRow>(() =>
            (supabase as any)
              .from('training_module_completions')
              .select('id, employee_id, curriculum_id, module_id, completed_at')
              .is('superseded_at', null)
              .not('completed_at', 'is', null),
          )
        : modulesP.then(async (modules) => {
            // Not widened: cadence is the module default, so a cycle can only be overdue once it completed
            // before now - interval. Prefilter per interval (a superset: the exact test stays in
            // overdueGuardSummaries below). Modules with no usable interval can never be overdue.
            const idsByCutoff = new Map<string, string[]>()
            for (const m of modules) {
              if (!m.refresher_interval_value || !m.refresher_interval_unit) continue
              const cutoff = lapseCutoffIso(nowMs, m.refresher_interval_value, m.refresher_interval_unit)
              idsByCutoff.set(cutoff, [...(idsByCutoff.get(cutoff) ?? []), m.id])
            }
            const parts = await Promise.all(
              [...idsByCutoff].map(([cutoff, moduleIds]) =>
                selectAllInChunks<CompletionRow>(moduleIds, (chunk) =>
                  (supabase as any)
                    .from('training_module_completions')
                    .select('id, employee_id, curriculum_id, module_id, completed_at')
                    .is('superseded_at', null)
                    .not('completed_at', 'is', null)
                    .in('module_id', chunk)
                    .lt('completed_at', cutoff),
                ),
              ),
            )
            // Back to the single read's order (id ascending) so guards come out in the same order as before.
            return parts.flat().sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
          })
      const [modules, emps, completions] = await Promise.all([modulesP, empsP, rawP])
      moduleById = new Map(modules.map((m) => [m.id, m]))
      guardById = new Map(emps.map((g) => [g.id, g]))
      raw = completions
    } catch {
      return UNAVAILABLE
    }
    // The embedded !inner joins used to drop a completion whose module or employee row isn't readable.
    raw = raw.filter((r) => moduleById.has(r.module_id) && guardById.has(r.employee_id))

    let cadenceCtx: Awaited<ReturnType<typeof loadCadenceContext>>
    try {
      cadenceCtx = await loadCadenceContext(
        supabase as any,
        raw.map((r) => r.employee_id),
        raw.map((r) => r.curriculum_id),
      )
    } catch {
      return UNAVAILABLE
    }
    const terminal = new Set<string>(EMPLOYEE_INACTIVE_STATUSES as readonly string[])
    const inputs: OverdueRowInput[] = raw
      .map((r): RefresherInput => {
        const mod = moduleById.get(r.module_id)
        const emp = guardById.get(r.employee_id)
        const cadence = cadenceCtx.cadenceFor(r.employee_id, r.curriculum_id, r.module_id, {
          value: mod?.refresher_interval_value ?? null,
          unit: mod?.refresher_interval_unit ?? null,
        })
        return {
          employeeId: r.employee_id,
          fullName: emp?.full_name ?? '—',
          detachmentId: emp?.detachment_id ?? null,
          status: emp?.status ?? undefined,
          completedAt: r.completed_at,
          intervalValue: cadence.value,
          intervalUnit: cadence.unit,
        }
      })
      .filter((r: RefresherInput) => r.detachmentId && activeIds.has(r.detachmentId) && r.status && !terminal.has(r.status))

    const guards = overdueGuardSummaries(inputs, Date.now())
    const items: AnomalyItem[] = guards.map((g) => ({
      id: g.employeeId,
      name: g.fullName,
      subText: `${g.overdueModules} module${g.overdueModules === 1 ? '' : 's'} overdue · oldest due ${fmtDay(g.oldestDueAt)}`,
      href: `/dashboard/admin/human-resources/employees/${g.employeeId}`,
      severity: 'danger',
    }))

    const count = items.length
    if (count === 0) {
      return { key: KEY, label: LABEL, classification: 'deployment', count: 0, severity: 'ok', items, drillHref: DRILL }
    }
    // Retro lens: which of these overdue guards WOULD be locked under current enforcement. A lost lock check keeps
    // the overdue list (it is complete without it) and says so, rather than reading as "nobody would be locked".
    const impact = await impactP.catch((error: unknown) => {
      console.error('[anomaly-training-refresher] the lock check did not load', { error })
      return null
    })
    if (!impact) {
      return {
        key: KEY, label: LABEL, classification: 'deployment',
        count, severity: 'danger', items, drillHref: DRILL, subtitle: 'could not check who would be locked',
      }
    }
    const lockedIds = new Set<string>(impact.lockedGuards.map((g) => g.employeeId))
    const withLock: AnomalyItem[] = items.map((it) => ({ ...it, wouldLock: lockedIds.has(it.id) }))
    const lockedCount = withLock.filter((it) => it.wouldLock).length
    return {
      key: KEY, label: LABEL, classification: 'deployment',
      count, severity: 'danger', items: withLock, drillHref: DRILL,
      subtitle: lockedCount > 0 ? `${lockedCount} would be locked under current enforcement` : undefined,
    }
  },
}
