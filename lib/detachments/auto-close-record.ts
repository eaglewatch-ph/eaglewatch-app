// lib/detachments/auto-close-record.ts
//
// Save each nightly auto-close run (table detachment_auto_close_runs, migration 20261122100200) and read the latest one back for the
// admin drill page's "Last night: N closed, M held" line. Recording NEVER fails the run: a failed insert is logged (constant message) and
// swallowed. The table ships with the migration, so a missing table is its own quiet state.

import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { MISSING_TABLE_CODES, hasCode } from '@/lib/deployment-stats/schema-errors'
import type { AutoCloseRunResult } from '@/lib/detachments/auto-close-run'

type Sb = SupabaseClient

/** The row to insert for one finished run. PURE. */
export function buildRunRecord(today: string, r: AutoCloseRunResult) {
  const held_by_reason: Record<string, number> = {}
  for (const src of [r.heldAtScan, r.heldAtCommit]) {
    for (const [k, n] of Object.entries(src)) held_by_reason[k] = (held_by_reason[k] ?? 0) + n
  }
  return {
    run_date: today,
    closed_count: r.closed,
    held_count: Object.values(held_by_reason).reduce((a, b) => a + b, 0),
    held_by_reason,
    failures: r.errors,
    skipped: r.skipped === 'disabled' ? 'disabled' : null,
    degraded: r.degraded,
  }
}

/** Write the run. Never throws; a run that could not even start (tables not installed) is not recorded. */
export async function recordAutoCloseRun(sb: Sb, today: string, result: AutoCloseRunResult): Promise<void> {
  if (result.skipped === 'not_installed') return
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (sb as any).from('detachment_auto_close_runs').insert(buildRunRecord(today, result))
    if (error) {
      if (hasCode(error, MISSING_TABLE_CODES)) console.warn('[auto-close] runs table not installed; run not recorded')
      else console.error('[auto-close] run record failed', { error })
    }
  } catch (error) {
    console.error('[auto-close] run record failed', { error })
  }
}

export type LastAutoCloseRun =
  | { state: 'ok'; run: { runDate: string; closed: number; held: number; skipped: boolean; degraded: boolean } | null }
  | { state: 'error' }

/** The newest recorded run (admin session client: RLS is admin-tier). Never throws. */
export async function loadLastAutoCloseRun(sb: Sb): Promise<LastAutoCloseRun> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (sb as any).from('detachment_auto_close_runs')
      .select('run_date, closed_count, held_count, skipped, degraded').order('ran_at', { ascending: false }).order('id', { ascending: false }).limit(1)
    if (error) {
      if (hasCode(error, MISSING_TABLE_CODES)) return { state: 'ok', run: null }
      console.error('[auto-close] last run read failed', { error })
      return { state: 'error' }
    }
    const row = Array.isArray(data) ? data[0] : null
    if (!row) return { state: 'ok', run: null }
    return { state: 'ok', run: { runDate: row.run_date, closed: row.closed_count, held: row.held_count, skipped: row.skipped === 'disabled', degraded: row.degraded === true } }
  } catch (error) {
    console.error('[auto-close] last run read failed', { error })
    return { state: 'error' }
  }
}

/** PURE: the line for the admin page. "Last night" when the run judged today or yesterday, else its date. */
export function lastRunText(res: LastAutoCloseRun, today: string): string {
  if (res.state === 'error') return "Couldn't read the last automatic-closing run."
  if (!res.run) return 'No run recorded yet'
  const { runDate, closed, held, skipped, degraded } = res.run
  const when = runDate >= addDaysPHT(today, -1) ? 'Last night' : `Last run (${formatShortDatePHT(runDate, { year: true })})`
  const tail = skipped ? ' · automatic closing was switched off' : degraded ? ' · finished with errors' : ''
  return `${when}: ${closed} closed, ${held} held${tail}`
}
