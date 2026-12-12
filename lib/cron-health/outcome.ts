import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { HeartbeatCron } from './types'
import { nextDurationBaseline, isSlowRun } from './duration'

/** Record a monitored cron's run outcome to app_settings. Best-effort — a write
 *  failure logs and returns; it must never mask the cron's real error or 500.
 *  The cron runs serially, so the read-modify-write of the failure counter /
 *  duration baseline has no concurrent writer.
 *
 *  `degraded` is a SUCCESSFUL run that self-reported partial failure: the fail
 *  counter resets and last_success bumps; the detail lands in errorKey so the
 *  page can show it. Duration is stamped on every outcome; the EMA baseline
 *  only folds in ok/degraded runs that are NOT themselves slow (a slow run
 *  folded in would absorb the spike and un-trip its own flag) and NOT flagged
 *  `skipFold` — skip runs (registry-gated / not the config day) would
 *  otherwise drag the EMA toward ~0 on mostly-skipping crons (weekly sweeps,
 *  gated digests) and false-flag the next real run. */
export async function recordCronOutcome(
  supabase: SupabaseClient,
  cron: HeartbeatCron,
  result: { status: 'ok' | 'degraded' | 'failed'; error: string | null; durationMs?: number | null; skipFold?: boolean },
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  try {
    const nowIso = new Date().toISOString()
    const durationMs =
      typeof result.durationMs === 'number' && Number.isFinite(result.durationMs) && result.durationMs >= 0
        ? Math.round(result.durationMs)
        : null
    const durationUpserts: { key: string; value: string; updated_at: string }[] = []
    if (durationMs != null) {
      durationUpserts.push({ key: cron.durationKey, value: String(durationMs), updated_at: nowIso })
      if (result.status !== 'failed' && !result.skipFold) {
        const { data: baseRow } = await sb
          .from('app_settings').select('value').eq('key', cron.durationBaselineKey).maybeSingle()
        const prevRaw = Number(baseRow?.value)
        const prevBaseline = Number.isFinite(prevRaw) && prevRaw > 0 ? prevRaw : null
        if (!isSlowRun(durationMs, prevBaseline)) {
          durationUpserts.push({
            key: cron.durationBaselineKey,
            value: String(nextDurationBaseline(prevBaseline, durationMs)),
            updated_at: nowIso,
          })
        }
      }
    }

    if (result.status !== 'failed') {
      await sb.from('app_settings').upsert(
        [
          { key: cron.statusKey, value: result.status, updated_at: nowIso },
          { key: cron.errorKey, value: result.status === 'degraded' ? (result.error ?? '').slice(0, 500) : '', updated_at: nowIso },
          { key: cron.failCountKey, value: '0', updated_at: nowIso },
          { key: cron.lastSuccessKey, value: nowIso, updated_at: nowIso },
          ...durationUpserts,
        ],
        { onConflict: 'key' },
      )
    } else {
      const { data } = await sb.from('app_settings').select('value').eq('key', cron.failCountKey).maybeSingle()
      const prev = Number(data?.value)
      const next = (Number.isFinite(prev) ? prev : 0) + 1
      await sb.from('app_settings').upsert(
        [
          { key: cron.statusKey, value: 'failed', updated_at: nowIso },
          { key: cron.errorKey, value: (result.error ?? '').slice(0, 500), updated_at: nowIso },
          { key: cron.failCountKey, value: String(next), updated_at: nowIso },
          ...durationUpserts,
        ],
        { onConflict: 'key' },
      )
    }
  } catch (e) {
    console.error('[cron-health] recordCronOutcome failed', e)
  }
}
