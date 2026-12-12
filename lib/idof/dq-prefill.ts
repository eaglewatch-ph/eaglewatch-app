// lib/idof/dq-prefill.ts
//
// Prefill for /dashboard/admin/clients/detachments/[id]/idofs/new?fromDq=1,
// the "File an IDOF" option of the store-shifts Data-quality Fix dialog.
// URL params are untrusted: invalid shift/req → no prefill at all; invalid
// hours/start → that field omitted (the form's own defaults apply); invalid ds/ns →
// the default 1 guard on the shift.

import type { IdofEntry } from '@/types/master-lists'

const DOW = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

/** A real calendar date: the regex shape AND a round-trip through a noon-UTC
 *  Date (so '2026-02-31' — which the shape alone admits — is rejected; JS would
 *  otherwise roll it into March, and Postgres would 22008 it on save). */
function isRealIsoDate(s: string): boolean {
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

/** A guard count param: a whole non-negative number the integer columns hold (≤ 9 digits), else undefined. */
function parseCount(s: string | undefined): number | undefined {
  return s != null && /^\d{1,9}$/.test(s) ? Number(s) : undefined
}

export function buildDqPrefill(p: { shift?: string; req?: string; hours?: string; start?: string; ds?: string; ns?: string }): Partial<IdofEntry> | undefined {
  if (p.shift !== 'day' && p.shift !== 'night') return undefined
  if (p.req !== 'increase' && p.req !== 'decrease') return undefined
  const prefill: Record<string, unknown> = {
    shift: p.shift,
    request_type: p.req,
    post_type: 'permanent',
    post_assignment: 'General',
    remarks: 'Filed from the store-shifts data-quality panel',
  }
  // The saved-count fix carries the store's saved DS / NS counts (the count ledger reads both columns whatever the
  // row's shift, like the saved-count stand-in). Both must be valid and non-zero in total, else 1 guard on the shift.
  const ds = parseCount(p.ds)
  const ns = parseCount(p.ns)
  const saved = ds != null && ns != null && ds + ns > 0
  for (const d of DOW) {
    prefill[`${d}_ds_count`] = saved ? ds : p.shift === 'day' ? 1 : 0
    prefill[`${d}_ns_count`] = saved ? ns : p.shift === 'night' ? 1 : 0
  }
  // Whole or fractional hours (e.g. '10.5' — a 06:00–16:30 window), 1–24.
  if (p.hours && /^\d{1,2}(\.\d{1,2})?$/.test(p.hours)) {
    const h = Number(p.hours)
    if (h >= 1 && h <= 24) prefill.hours_per_day = h
  }
  if (p.start && isRealIsoDate(p.start)) prefill.start_date = p.start
  return prefill as Partial<IdofEntry>
}
