// lib/fatigue/fatigue-sweep.ts
// I/O for the two Guard Fatigue crons. The rules and the message text are pure
// (fatigue-rules.ts / fatigue-digest.ts); this module only reads, dispatches
// and stamps.
//
// ── Why this reads the VIEW and not get_current_duty_streaks() ──────────────
// The anomaly card calls the RPC. A cron cannot. get_current_duty_streaks is
// SECURITY DEFINER and opens with `if not public.is_active_user() then raise`,
// and is_active_user() is `exists(select 1 from profiles where id = auth.uid()
// and status='active')`. Under the service-role client a cron has no session,
// so auth.uid() is NULL, the guard is false, and the RPC raises 42501 — the
// cron would go red (or worse, be caught and report zero fatigued guards).
// v_dtr_duty_streak_current is granted to service_role directly and carries the
// identical columns, so the cron reads it and applies the same three filters
// (min streak / recency / evidence) in the WHERE clause.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { createDigestRunCadence } from '@/lib/notifications/digest-cadence'
import {
  ACTIONABLE_EVIDENCE,
  FATIGUE_ALERT_DAYS,
  FATIGUE_WATCH_DAYS,
  classifyFatigueAlerts,
  episodeKey,
  streakStartDate,
  type AlertLedger,
  type FatigueRow,
  type FiredAlert,
} from './fatigue-rules'
import { buildAdminFatigueAlert, buildSupervisorFatigueDigests } from './fatigue-digest'

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

// ---------------------------------------------------------------------------
// Population read
// ---------------------------------------------------------------------------

/**
 * Current fatigue population at or above `minStreak`, name-resolved.
 *
 * Mirrors the anomaly card's three conditions exactly: streak length, still
 * current (worked at/after yesterday, so guards who have since rested drop
 * out), and an actionable streak-start verdict. `unknown` is excluded here for
 * the same reason it is excluded there — the day before the run predates the
 * site's filing start, so a "streak" there is an artifact of when the data
 * begins, not of anyone working.
 */
export async function loadFatiguePopulation(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  today: string,
  minStreak: number,
): Promise<FatigueRow[]> {
  const recentCutoff = addDaysPHT(today, -1)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = await fetchAllRows<any>(
    () => admin
      .from('v_dtr_duty_streak_current')
      .select('guard_id, detachment_id, latest_work_date, current_duty_streak, shift, streak_start_evidence')
      .gte('current_duty_streak', minStreak)
      .gte('latest_work_date', recentCutoff)
      .in('streak_start_evidence', ACTIONABLE_EVIDENCE),
    1000,
    // The view has no `id`; guard_id is its unique key (verified 342/342), so
    // it is a total ordering and pages cannot overlap.
    { tiebreak: ['guard_id'] },
  )

  if (raw.length === 0) return []

  const guardIds = [...new Set(raw.map((r) => r.guard_id).filter(Boolean))] as string[]
  const detIds = [...new Set(raw.map((r) => r.detachment_id).filter(Boolean))] as string[]

  const guardNames = new Map<string, string>()
  for (const ids of chunk(guardIds, 50)) {
    const { data } = await admin.from('employees').select('id, full_name').in('id', ids)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const g of (data ?? []) as any[]) guardNames.set(g.id, g.full_name)
  }
  const detNames = new Map<string, string>()
  // wide-scope-ok: ids come from the fatigue population (bounded by streak
  // threshold + recency), not from a user's detachment scope; chunked at 50.
  for (const ids of chunk(detIds, 50)) {
    const { data } = await admin.from('detachments').select('id, name').in('id', ids)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const d of (data ?? []) as any[]) detNames.set(d.id, d.name)
  }

  return raw.map((r) => {
    const streak = Number(r.current_duty_streak)
    return {
      guardId: r.guard_id,
      detachmentId: r.detachment_id ?? null,
      latestWorkDate: r.latest_work_date,
      streak,
      shift: r.shift ?? null,
      evidence: r.streak_start_evidence ?? null,
      guardName: guardNames.get(r.guard_id) ?? 'Guard',
      detachmentName: r.detachment_id ? (detNames.get(r.detachment_id) ?? 'Unknown detachment') : 'Unassigned',
      streakStart: streakStartDate(r.latest_work_date, streak),
    }
  })
}

// ---------------------------------------------------------------------------
// Daily admin alert
// ---------------------------------------------------------------------------

export type AlertSweepDeps = {
  today: string
  loadPopulation: () => Promise<FatigueRow[]>
  loadLedger: (rows: FatigueRow[]) => Promise<AlertLedger>
  sendAdminAlert: (d: { title: string; body: string; fired: FiredAlert[] }) => Promise<void>
  stampLedger: (fired: FiredAlert[]) => Promise<void>
}

export type AlertSweepResult = { scanned: number; fired: number; escalations: number }

/**
 * Orchestrator: read → classify → alert → stamp.
 *
 * Order matters. The alert is sent BEFORE the ledger is stamped, so a throw
 * leaves nothing stamped and tomorrow's run retries cleanly. The stamp itself
 * runs even when the registry kind is disabled — notifyAdmins returns silently
 * in that case, and NOT stamping would let a week of silence turn into a flood
 * of "newly at 14+ days" the moment somebody re-enables the kind.
 */
export async function runAlertSweepWithDeps(deps: AlertSweepDeps): Promise<AlertSweepResult> {
  const population = await deps.loadPopulation()
  const ledger = await deps.loadLedger(population)
  const fired = classifyFatigueAlerts(population, ledger)

  if (fired.length === 0) {
    return { scanned: population.length, fired: 0, escalations: 0 }
  }

  const alert = buildAdminFatigueAlert(fired)
  if (alert) await deps.sendAdminAlert({ ...alert, fired })
  await deps.stampLedger(fired)

  return {
    scanned: population.length,
    fired: fired.length,
    escalations: fired.filter((r) => r.escalation).length,
  }
}

/** Real-deps wrapper used by the daily cron route. */
export async function runFatigueAlertSweep(): Promise<AlertSweepResult> {
  const admin = createAdminClient()
  const today = todayPHT()

  return runAlertSweepWithDeps({
    today,
    loadPopulation: () => loadFatiguePopulation(admin, today, FATIGUE_ALERT_DAYS),
    loadLedger: async (rows) => {
      const ledger: AlertLedger = new Map()
      const ids = [...new Set(rows.map((r) => r.guardId))]
      for (const batch of chunk(ids, 50)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data } = await (admin as any)
          .from('guard_fatigue_alerts')
          .select('guard_id, streak_start_date, alerted_at_streak')
          .in('guard_id', batch)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const row of (data ?? []) as any[]) {
          ledger.set(episodeKey(row.guard_id, row.streak_start_date), Number(row.alerted_at_streak))
        }
      }
      return ledger
    },
    sendAdminAlert: async ({ title, body, fired }) => {
      await notifyAdmins({
        allFailed: 'queue',
        type: 'guard.fatigue_alert',
        priority: 'high',
        title,
        body,
        resourceType: 'employees',
        // Single-guard alerts deep-link to that guard; multi-guard alerts fall
        // through to the anomaly list (adminNotificationHref).
        resourceId: fired.length === 1 ? fired[0].guardId : undefined,
        // Deep link comes from adminNotificationHref's explicit case, not the
        // payload — this kind has no per-fire URL to snapshot.
        payload: {
          count: fired.length,
          escalations: fired.filter((r) => r.escalation).length,
          worst_streak: Math.max(...fired.map((r) => r.streak)),
        },
      })
    },
    stampLedger: async (fired) => {
      const now = new Date().toISOString()
      const rows = fired.map((r) => ({
        guard_id: r.guardId,
        streak_start_date: r.streakStart,
        detachment_id: r.detachmentId,
        alerted_at_streak: r.streak,
        last_alerted_at: now,
      }))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (admin as any)
        .from('guard_fatigue_alerts')
        .upsert(rows, { onConflict: 'guard_id,streak_start_date' })
      // Throwing here marks the run failed and retries tomorrow. That is the
      // safe direction: an un-stamped episode re-alerts (a duplicate), a
      // wrongly-stamped one goes silent for a week.
      if (error) throw error
    },
  })
}

// ---------------------------------------------------------------------------
// Weekly supervisor digest
// ---------------------------------------------------------------------------

export type DigestSweepDeps = {
  loadPopulation: () => Promise<FatigueRow[]>
  sendSupervisorDigest: (detachmentId: string, d: { title: string; body: string }) => Promise<void>
}

export type DigestSweepResult = { scanned: number; detachments: number; errors: number }

/** Orchestrator: read → per-detachment digest. One failing detachment does not
 *  abort the rest — a site whose supervisors cannot be resolved must not cost
 *  every other site its weekly digest. */
export async function runDigestSweepWithDeps(deps: DigestSweepDeps): Promise<DigestSweepResult> {
  const population = await deps.loadPopulation()
  const digests = buildSupervisorFatigueDigests(population)

  let errors = 0
  let sent = 0
  for (const [detId, d] of digests) {
    try {
      await deps.sendSupervisorDigest(detId, d)
      sent++
    } catch (e) {
      errors++
      console.error('[guard-fatigue-digest] detachment failed', { detachmentId: detId, error: e })
    }
  }
  return { scanned: population.length, detachments: sent, errors }
}

/** Real-deps wrapper used by the weekly cron route. */
export async function runFatigueDigestSweep(): Promise<DigestSweepResult> {
  const admin = createAdminClient()
  const today = todayPHT()

  // Digest cadence dial (owner-tunable). Claimed LAZILY and MEMOIZED: this kind
  // fires once per detachment in a loop, and claiming per-detachment would let
  // the first detachment burn the last one's slot for the same kind in the same
  // run. One claim per run, on the first actual send; given back at the end of the run when no email went out and no send threw (#1996).
  const run = createDigestRunCadence('supervisor', 'guard.fatigue_digest')

  return runDigestSweepWithDeps({
    loadPopulation: () => loadFatiguePopulation(admin, today, FATIGUE_WATCH_DAYS),
    sendSupervisorDigest: async (detachmentId, { title, body }) => {
      await run.send((g) => notifySupervisors({
        allFailed: 'queue',
        inboxVia: 'daily-summary',
        type: 'guard.fatigue_digest',
        priority: 'medium',
        detachmentId,
        title,
        body,
        payload: {},
        restrictChannels: g.send ? undefined : ['in_app'],
        // Stable per day and site (the cron is weekly; a same-day retry after a released slot cannot email a supervisor twice, #1995).
        idempotencyBase: `guard.fatigue_digest:${today}:${detachmentId}`,
      }))
    },
  }).finally(() => run.finish())
}
