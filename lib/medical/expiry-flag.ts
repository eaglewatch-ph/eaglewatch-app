// Cohort membership for the employees-masterlist "Medical expired" facet.
//
// Mirrors `lib/awol/rehire-flag.ts:listFlaggedEmployeeIds`: seed from the
// EVIDENCE table with an indexed predicate, bounded by a CAP, and fail LOUD on
// error or truncation. Never scan `employees` — the flagged cohort (1,212
// guards) is an order of magnitude smaller than the 11,211-row roster, so
// querying the records and collecting ids is far cheaper than the reverse.
//
// There is no sibling expansion here (unlike the AWOL flag): a lapsed medical
// is a fact about a live 201 file, not about a person's history across
// re-applications, so it must not travel to a sibling `employees` row.

import { DOC201_MEDICAL_KEYS } from '@/lib/doc201/expiry'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

// The three Supabase client flavours share this call surface; typing as any
// crosses the stale-generated-types boundary (repo convention).
/* eslint-disable @typescript-eslint/no-explicit-any */

/** Runaway guard only — `fetchAllRows` already pages past PostgREST's ceiling,
 *  so this is a "the world changed shape" tripwire, not a truncation check.
 *  The real cohort is ~1,327 records / ~1,212 guards. */
const CAP = 20000

/**
 * Employee ids with at least one EXPIRED medical doc (APE or Chest PA).
 *
 * `.lt('expiry_date', today)` matches `classifyExpiry`'s "expired" bucket
 * exactly — `expiry_date` is a `date` column and `todayPHT()` is a `YYYY-MM-DD`
 * string, so the SQL comparison and the TS classifier agree with no drift.
 *
 * Docs whose renewal is already filed and awaiting verification are excluded,
 * the same exclusion `buildGuardDoc201Summary` / `buildDoc201Slots` apply —
 * chasing someone for a renewal they already submitted is the bug this avoids,
 * and it keeps the facet consistent with the profile row and header chip.
 *
 * MUST page via `fetchAllRows`. A bare `.limit(n)` does NOT lift PostgREST's
 * `db-max-rows` ceiling of 1,000 — it silently returns the first 1,000 rows and
 * reports no error, so a `rows.length >= CAP` tripwire set above 1,000 can never
 * fire. That is not hypothetical: shipped that way, this cohort's 1,327 expired
 * records were cut to 1,000, and the facet, the row badges, the CSV export and
 * bulk selection all agreed on a confidently wrong 902 guards instead of 1,194.
 * A chase list that quietly loses a quarter of its cohort is worse than one that
 * errors. `fetchAllRows` also appends a unique `id` tiebreak so OFFSET paging
 * can't drop rows to ties.
 */
export async function listExpiredMedicalIds(client: any): Promise<Set<string>> {
  const today = getRequestTodayPHT()
  const rows = await fetchAllRows<{ employee_id: string }>(() =>
    client
      .from('employee_document_records')
      .select('id, employee_id, document_types!inner(key)')
      .in('document_types.key', DOC201_MEDICAL_KEYS as unknown as string[])
      .lt('expiry_date', today)
      .is('pending_renewal_id', null),
  )
  if (rows.length >= CAP) {
    throw new Error(`expired-medical read exceeded CAP (${CAP}) — refusing to under-report`)
  }
  return new Set(rows.map((r) => r.employee_id))
}
