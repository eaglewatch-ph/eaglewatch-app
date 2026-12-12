// app/api/cron/db-rollback-ratio/route.ts
//
// Vercel-Cron, hourly at :35 UTC. Reads the database's cumulative transaction
// counters, compares them with the previous hour's reading, and alerts when
// rolled-back transactions cross the threshold.
//
// WHY. From 2026-09-04 to 2026-09-10, 98.5% of every transaction on production
// was a rollback — for SIX DAYS — and nothing said so. It surfaced because
// somebody went looking at a CPU graph. The judgement (and the measured
// thresholds) live in lib/db-health/rollback-ratio.ts with tests; this route is
// the plumbing around it.
//
// Bearer auth, admin-client guard, heartbeat and outcome recording all live in
// withCronHealth. Shaped after app/api/cron/dmc-drift-sweep/route.ts: read prior
// state, decide in a pure helper, notify, then advance the state.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { dbRollbackRatio } from '@/lib/cron-health/registry'
import {
  decideRollbackAlert,
  buildRollbackAlertMessage,
  computeBreakdownDelta,
  breakdownFromRpc,
  parseStoredBreakdown,
  trackWalsenders,
  type TxnSample,
} from '@/lib/db-health/rollback-ratio'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'db.rollback_ratio_alert'
const SAMPLE_KEY = 'db.rollback_ratio.last_sample'

/** Tolerate a malformed/absent blob by treating it as "no prior sample". */
function parseSample(raw: unknown): TxnSample | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const v = JSON.parse(raw) as Partial<TxnSample>
    if (typeof v?.at !== 'string') return null
    if (typeof v?.commits !== 'number' || typeof v?.rollbacks !== 'number') return null
    return {
      at: v.at,
      commits: v.commits,
      rollbacks: v.rollbacks,
      statsReset: typeof v.statsReset === 'string' ? v.statsReset : null,
      // Samples stored before the per-role breakdown existed have none: tolerated.
      breakdown: parseStoredBreakdown(v.breakdown),
    }
  } catch {
    return null
  }
}

export const GET = withCronHealth(dbRollbackRatio, async (sb) => {
  // The baseline first, before either RPC. A failed read must THROW: reading it as "no row" would report
  // first-sample and the upsert below would overwrite a good baseline (nulling every tracked walsender base).
  const { data: prevRow, error: prevError } = await sb
    .from('app_settings')
    .select('value')
    .eq('key', SAMPLE_KEY)
    .maybeSingle()
  if (prevError) throw new Error(`app_settings read failed: ${prevError.message ?? prevError.code}`)
  const prev = parseSample((prevRow as { value?: unknown } | null)?.value)

  // pg_stat_database is in pg_catalog, which PostgREST does not expose — hence
  // the dual-gated SECURITY DEFINER RPC from 20260911150000.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (sb as any).rpc('db_txn_counters')
  // THROW, never return: withCronHealth records a `return` as a successful run,
  // so a returned error would leave the cron looking healthy while blind.
  if (error) throw new Error(`db_txn_counters failed: ${error.message}`)

  const row = (Array.isArray(data) ? data[0] : data) as
    | { commits: number | string; rollbacks: number | string; stats_reset: string | null }
    | undefined
  if (!row) throw new Error('db_txn_counters returned no row')

  // bigint comes back from PostgREST as a STRING — coerce or every delta below
  // is string concatenation.
  const now: TxnSample = {
    at: new Date().toISOString(),
    commits: Number(row.commits),
    rollbacks: Number(row.rollbacks),
    statsReset: row.stats_reset ?? null,
  }
  if (!Number.isFinite(now.commits) || !Number.isFinite(now.rollbacks)) {
    throw new Error(`db_txn_counters returned non-numeric counters: ${JSON.stringify(row)}`)
  }

  // Who rolled back (20261224090000). Best-effort: the core alert must still fire if this
  // RPC is missing, denied or errors, so a failure here keeps going without a breakdown.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: bdData, error: bdError } = await (sb as any).rpc('db_txn_rollback_breakdown')
  if (bdError) {
    console.error('[db-rollback-ratio] rollback breakdown unavailable; alerting without it', { error: bdError })
  } else {
    now.breakdown = breakdownFromRpc(bdData)
    // Carry each walsender's start marker (xmaxBase) forward so a later hour can size its tally (#2410).
    if (now.breakdown?.walsenders) now.breakdown.walsenders = trackWalsenders(prev, now)
  }

  const verdict = decideRollbackAlert(prev, now)

  if (verdict.fire) {
    const outcome = computeBreakdownDelta(prev, now, verdict.rollbackDelta)
    const bd = outcome.breakdown
    const { title, body } = buildRollbackAlertMessage(verdict, outcome)
    await notifyAdmins({
      allFailed: 'queue',
      type: KIND,
      priority: 'critical',
      resourceType: 'database',
      title,
      body,
      payload: {
        reason: verdict.reason,
        ratio_pct: verdict.ratioPct,
        rollback_delta: verdict.rollbackDelta,
        raw_rollback_delta: verdict.rawRollbackDelta,
        replication_allowance: verdict.replicationAllowance,
        replication_withheld: verdict.replicationWithheld,
        replication_sessions_ended: verdict.replicationSessionsEnded,
        commit_delta: verdict.commitDelta,
        window_minutes: verdict.minutes,
        commits_total: now.commits,
        rollbacks_total: now.rollbacks,
        breakdown_available: bd !== null,
        by_role: bd ? Object.fromEntries(bd.byRole.map((r) => [r.role, r.delta])) : null,
        by_role_others: bd ? bd.others : null,
        without_statement: bd ? bd.withoutStatement : null,
        sessions_abandoned_delta: bd ? bd.sessionsAbandoned : null,
        sessions_fatal_delta: bd ? bd.sessionsFatal : null,
        sessions_killed_delta: bd ? bd.sessionsKilled : null,
      },
    })
  }

  // Advance on every successful run, fired or not, so steady state is silent and
  // the next window is measured from here. A throw above skips this, so a failed
  // run re-compares against the last GOOD sample rather than a partial one.
  await sb
    .from('app_settings')
    .upsert({ key: SAMPLE_KEY, value: JSON.stringify(now) }, { onConflict: 'key' })

  // `degraded` keeps the unhealthy state visible on the cron-health page between
  // notifications — the right use per the registry's own guidance, since a high
  // ratio persists across runs while the alert itself dedupes to one row.
  return verdict.fire
    ? {
        fired: 1,
        degraded: true,
        degraded_detail:
          `rollback ratio ${(verdict.ratioPct ?? 0).toFixed(1)}% ` +
          `(${verdict.rollbackDelta} rolled back vs ${verdict.commitDelta} committed ` +
          `over ${verdict.minutes} min) — reason: ${verdict.reason}`,
      }
    : {
        fired: 0,
        reason: verdict.reason,
        ratio_pct: verdict.ratioPct,
        ...(verdict.replicationAllowance > 0 ? { replication_allowance: verdict.replicationAllowance } : {}),
        ...(verdict.replicationWithheld ? { replication_withheld: true } : {}),
      }
})
