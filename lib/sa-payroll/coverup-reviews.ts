// lib/sa-payroll/coverup-reviews.ts
// Pay-status sidecar for cover-up guard duties (sa_coverup_reviews, keyed on
// the dtr_entries row the ledger cover-up already carries). Absence of a row
// means the default: paid via guard payroll, nothing to do.

import type { SupabaseClient } from '@supabase/supabase-js'
import { selectInChunks } from '@/lib/supabase/chunked-in'

export type CoverupPayStatus = 'via_guard_payroll' | 'needs_adjustment' | 'resolved'
export const COVERUP_PAY_STATUSES: CoverupPayStatus[] = ['via_guard_payroll', 'needs_adjustment', 'resolved']

export const COVERUP_PAY_LABELS: Record<CoverupPayStatus, string> = {
  via_guard_payroll: 'Via guard payroll',
  needs_adjustment: 'Needs adjustment',
  resolved: 'Resolved',
}

/**
 * The scope (post + store) a cover-up cell is at, as the pay review carries it: '<detachment_id>|<store_id>', an empty side = none. Mirrors the SQL in
 * sa_coverup_reviews_guard_worked_cell (20270117100700), which refuses a review whose carried scope is no longer the cell's current one (a Day-Off / Start moved it since the admin opened it).
 */
export function coverupScopeKey(detachmentId: string | null | undefined, storeId: string | null | undefined): string {
  return `${detachmentId ?? ''}|${storeId ?? ''}`
}

export type CoverupReview = { payStatus: CoverupPayStatus; notes: string | null }
export type CoverupPaySummary = Record<CoverupPayStatus, number>

/** Pure: cover-up dtrEntryIds + review rows → per-status counts (missing row = default). */
export function summarizeCoverupPay(
  dtrEntryIds: string[],
  reviews: Map<string, CoverupReview>,
): CoverupPaySummary {
  const out: CoverupPaySummary = { via_guard_payroll: 0, needs_adjustment: 0, resolved: 0 }
  for (const id of dtrEntryIds) {
    out[reviews.get(id)?.payStatus ?? 'via_guard_payroll'] += 1
  }
  return out
}

/** Fetch review rows for a set of cover-up dtr entries (chunked — never 100+ ids in one .in()). */
export async function getCoverupReviews(
  supabase: SupabaseClient,
  dtrEntryIds: string[],
): Promise<Map<string, CoverupReview>> {
  if (dtrEntryIds.length === 0) return new Map()
  type Row = { dtr_entry_id: string; pay_status: CoverupPayStatus; notes: string | null }
  const rows = await selectInChunks<Row>(dtrEntryIds, (chunk) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('sa_coverup_reviews')
      .select('dtr_entry_id, pay_status, notes')
      .in('dtr_entry_id', chunk),
  )
  return new Map(rows.map((r) => [r.dtr_entry_id, { payStatus: r.pay_status, notes: r.notes }]))
}
