// lib/sa-payroll/day-reviews-read.ts
//
// Reads of sa_payroll_day_reviews. Service-role client, AFTER the caller's gate. Both THROW on a read error: the approve gate and the pages
// treat a throw as "unavailable" - an unreadable table is never "no ticks" (and never "all ticked").

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

/* eslint-disable @typescript-eslint/no-explicit-any */

export type DayReviewRow = {
  dmcId: string
  workDate: string
  reviewedBy: string
  reviewedAt: string
  dayFingerprint: string
  dayFingerprintVersion: number
}

type Raw = { dmc_id: string; work_date: string; reviewed_by: string; reviewed_at: string; day_fingerprint: string; day_fingerprint_version: number }

export async function loadDayReviewsForDmc(admin: SupabaseClient, dmcId: string): Promise<DayReviewRow[]> {
  const rows = await fetchAllRows<Raw>(() => (admin as any).from('sa_payroll_day_reviews')
    .select('dmc_id, work_date, reviewed_by, reviewed_at, day_fingerprint, day_fingerprint_version')
    .eq('dmc_id', dmcId))
  return rows.map((r) => ({
    dmcId: r.dmc_id, workDate: r.work_date, reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at,
    dayFingerprint: r.day_fingerprint, dayFingerprintVersion: Number(r.day_fingerprint_version),
  }))
}

/** The approve-time read. day_review_rev FIRST, then the reviews: a tick/untick landing after the rev read bumps the rev, so the approve CAS
 *  `.eq('day_review_rev', rev)` fails instead of approving a stale view. Throws when either read fails: unreadable is never "rev 0" or "no ticks". */
export async function loadDayReviewSnapshot(admin: SupabaseClient, dmcId: string): Promise<{ rev: number; reviews: DayReviewRow[] }> {
  const { data, error } = await (admin as any).from('sa_payroll_dmcs').select('day_review_rev').eq('id', dmcId).maybeSingle()
  const rev = Number((data as { day_review_rev?: unknown } | null)?.day_review_rev)
  if (error || !data || !Number.isInteger(rev)) throw new Error('day_review_rev unreadable')
  return { rev, reviews: await loadDayReviewsForDmc(admin, dmcId) }
}

/** Queue progress: the work dates the caller has ticked, per DMC (every requested id present; [] when none). The queue counts DISTINCT dates inside the
 *  DMC's period from these, so a stray out-of-period tick can never read as 17/16. Throws on a read error (unreadable is never "no ticks"). */
export async function listMyDayReviewDates(admin: SupabaseClient, dmcIds: string[], userId: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(dmcIds.map((id) => [id, []]))
  if (dmcIds.length === 0) return out
  const rows = await selectAllInChunks<{ dmc_id: string; work_date: string }>(dmcIds, (chunk) => (admin as any).from('sa_payroll_day_reviews')
    .select('dmc_id, work_date').in('dmc_id', chunk).eq('reviewed_by', userId))
  for (const r of rows) (out.get(r.dmc_id) ?? out.set(r.dmc_id, []).get(r.dmc_id)!).push(r.work_date)
  return out
}
