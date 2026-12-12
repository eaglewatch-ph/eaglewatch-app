// lib/sa-payroll/backlog-context.ts — per-window context for the Compliance page and CSV:
// last refused Submit, last reminder, last sound-off. Each loader reports a failed read as { ok:false } (unknown),
// never as "none".

import 'server-only'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { UNSUBMITTED_NUDGE_KIND } from './unsubmitted-shared'
import { loadSubmitAttempts, showRefusalPill, type RefusedSubmit } from './submit-attempts'
import { windowKey } from './obligations'
import { saPeriodWindowKey } from './periods'
import { phtDateOf } from './duty-ledger'
import { readFailed } from './read-failed'
import type { DmcRowWithReview } from './compliance-inputs'

/* eslint-disable @typescript-eslint/no-explicit-any */

export function lastRefusalByWindow(dmcRows: DmcRowWithReview[], refusals: Map<string, RefusedSubmit>): Map<string, RefusedSubmit> {
  const out = new Map<string, RefusedSubmit>()
  for (const d of dmcRows) {
    if (!d.period_start || !d.period_end) continue
    const r = refusals.get(d.id)
    if (!r || !showRefusalPill({ submitted_at: d.submitted_at, reviewed_at: d.reviewed_at }, r)) continue
    const k = windowKey(d.sa_id, d.period_start, d.period_end)
    const cur = out.get(k)
    if (!cur || Date.parse(r.at) > Date.parse(cur.at)) out.set(k, r)
  }
  return out
}

/** Admin client AFTER the page/action gate (audit_log SELECT is super-admin only under RLS). */
export async function loadLastRefusals(
  admin: any | null,
  dmcRows: DmcRowWithReview[],
): Promise<{ ok: true; byWindow: Map<string, RefusedSubmit> } | { ok: false }> {
  if (!admin) return { ok: false }
  const a = await loadSubmitAttempts(admin, dmcRows.filter((d) => d.submitted_at === null).map((d) => d.id))
  return a.ok ? { ok: true, byWindow: lastRefusalByWindow(dmcRows, a.byDmc) } : { ok: false }
}

type ReminderRow = { related_guard_id: string; created_at: string; period_ids: string[] | null }

export function lastReminderByWindow(
  rows: ReminderRow[],
  twinIdsByWindow: Map<string, string[]>,
  windows: Array<{ saId: string; start: string; end: string }>,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const w of windows) {
    const ids = new Set(twinIdsByWindow.get(saPeriodWindowKey({ start_date: w.start, end_date: w.end })) ?? [])
    let best: string | null = null
    for (const r of rows) {
      if (r.related_guard_id !== w.saId || !r.period_ids?.some((p) => ids.has(p))) continue
      if (!best || Date.parse(r.created_at) > Date.parse(best)) best = r.created_at
    }
    if (best) out.set(windowKey(w.saId, w.start, w.end), best)
  }
  return out
}

/** Only related_guard_id / created_at / payload->period_ids — never recipient_id. Admin client AFTER the gate
 *  (a session client only sees the caller's own notifications). */
export async function loadLastReminders(
  admin: any | null,
  saIds: string[],
): Promise<{ ok: true; rows: ReminderRow[] } | { ok: false }> {
  if (!admin) return { ok: false }
  try {
    const rows = await selectAllInChunks<ReminderRow>(saIds, (chunk) => admin
      .from('notifications')
      .select('related_guard_id, created_at, period_ids:payload->period_ids')
      .eq('kind', UNSUBMITTED_NUDGE_KIND)
      .in('related_guard_id', chunk))
    return { ok: true, rows }
  } catch (e) {
    console.error('[sa-payroll] last-reminder read failed', e)
    return { ok: false }
  }
}

/** PHT date of each SA's LAST sound-off. Like readFirstSoundoffDates this REPORTS a
 *  failed read (ok:false): "days since last sound-off" is unknown, never "never filed". */
export async function loadLastSoundoffDates(
  supabase: any,
  saIds: string[],
): Promise<{ ok: true; dates: Record<string, string | null> } | { ok: false }> {
  try {
    const entries = await Promise.all(saIds.map(async (id) => {
      const { data, error, status } = await supabase.from('sa_soundoffs').select('submitted_at')
        .eq('sa_id', id).is('deleted_at', null).order('submitted_at', { ascending: false }).limit(1).maybeSingle()
      if (readFailed({ error, status })) throw error ?? new Error('last sound-off read never reached the server')
      return [id, data?.submitted_at ? phtDateOf(data.submitted_at) : null] as const
    }))
    return { ok: true, dates: Object.fromEntries(entries) as Record<string, string | null> }
  } catch (e) {
    console.error('[sa-payroll] last-sound-off read failed', e)
    return { ok: false }
  }
}
