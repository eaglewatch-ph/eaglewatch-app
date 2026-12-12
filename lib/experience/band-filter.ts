// lib/experience/band-filter.ts
// Shared experience-band facet predicate — dependency-free (no 'use server',
// no server-only), safe to import from both client and server modules.
// Extracted from the duplicated inline predicate in
// app/dashboard/admin/human-resources/employees/list/page.tsx:applyFilters
// and export-loader.ts:buildQuery so the two stay in sync.
import { bandDayRange } from './constants'
import type { ExperienceBand } from './types'

/** Apply the experience-band facet predicate to a PostgREST query builder.
 *  unknown → has_usable_start=false; else has_usable_start=true + ew_days in [min,max).
 *
 *  Bounds are CEIL'd to integers: `experience_ew_days` is an int column and
 *  PostgREST casts filter literals to the column's type — a fractional bound
 *  ("365.25") is rejected with 22P02 and the whole query 400s (rows render
 *  as zero — this silently broke the facet from PR3 until caught live).
 *  Ceiling preserves the exact integer-day semantics of yearsBand's
 *  fractional comparison: days >= 365.25 ⇔ days >= 366, days < 1095.75 ⇔
 *  days < 1096. */
export function applyExperienceBandFilter<Q>(query: Q, band: ExperienceBand): Q {
  const q = query as any
  if (band === 'unknown') return q.eq('experience_has_usable_start', false)
  const r = bandDayRange(band)
  if (!r) return q
  let out = q.eq('experience_has_usable_start', true).gte('experience_ew_days', Math.ceil(r.minDays))
  if (r.maxDays != null) out = out.lt('experience_ew_days', Math.ceil(r.maxDays))
  return out
}
