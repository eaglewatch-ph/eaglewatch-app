// lib/doc201/read.ts
//
// Server-side readers for the 201-files portal surfaces. All record reads
// exclude EMPLOYEE_INACTIVE_STATUSES at READ time (spec PR2 addendum §2) —
// the importer's write-time skip is not sufficient because guards can go
// terminal after their records were written.

import { DOC201_DOC_KEYS, DOC201_LESC_KEY, type Doc201DocKey, type Doc201GridKey } from './expiry'
import { computeDoc201Freshness, unrecordedColumns, type Doc201Freshness } from './freshness'
import { phtDateOf, addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { Doc201Record, Doc201RenewedEvent } from './portal-rows'
import { DOC201_RENEWAL_FIELD, DOC201_RENEWAL_READ_KINDS, renewalSourceOf } from './renewal-events'
import { isSelfSubmittedBy, type Doc201PendingSubmission } from './renewal'
import { selectInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { resolveUserNames } from '@/lib/employees/user-names'

// The three Supabase client flavours share this call surface; typing as any
// crosses the stale-generated-types boundary (repo convention).
/* eslint-disable @typescript-eslint/no-explicit-any */

// Error-handling split: getDoc201TypeMap THROWS (the type map is a hard
// dependency every other reader needs — a failure must be loud). The record/
// event/last-import readers DEGRADE to empty/null so a transient read failure
// shows an empty state instead of crashing the portal; getDoc201LastImport
// additionally logs so a real backend error isn't mistaken for "no import yet".

/** id → key map for the record-backed 201 doc types. */
export async function getDoc201TypeMap(supabase: any): Promise<Map<string, Doc201DocKey>> {
  const { data, error } = await supabase
    .from('document_types')
    .select('id, key')
    .in('key', DOC201_DOC_KEYS as unknown as string[])
  if (error) throw new Error(`document_types read failed: ${error.message}`)
  return new Map((data ?? []).map((t: any) => [t.id as string, t.key as Doc201DocKey]))
}

/** id → grid key map for HISTORY EVENT readers: the record-backed types plus `security_license` → 'lesc'. Import and
 *  hand-edit events are typed with the Security License id, which `getDoc201TypeMap` (record-backed types only)
 *  does not know. Record readers keep using `getDoc201TypeMap`: licence dates live on `employees`, not in records. */
export async function getDoc201EventTypeMap(supabase: any): Promise<Map<string, Doc201GridKey>> {
  const { data, error } = await supabase
    .from('document_types')
    .select('id, key')
    .in('key', [...DOC201_DOC_KEYS, 'security_license'])
  if (error) throw new Error(`document_types read failed: ${error.message}`)
  return new Map(
    (data ?? []).map((t: any) => [
      t.id as string,
      (t.key === 'security_license' ? DOC201_LESC_KEY : t.key) as Doc201GridKey,
    ]),
  )
}

/**
 * All dated 201-doc records for the given employees (already scoped +
 * status-filtered by the caller's employee list — records are fetched BY
 * employee id, so terminal guards simply aren't in the id list).
 *
 * `opts` narrows the result set at the query level for callers that only
 * want the records that are actually actionable — everything defaults to
 * off, so every EXISTING caller (the full grid pages, the profile tab, the
 * per-detachment chase export) is unaffected:
 *   - `expiredBefore`: adds `expiry_date < expiredBefore`. Pass today's PHT
 *     date (`todayPHT()`) to match `classifyExpiry`'s "expired" bucket
 *     exactly — `expiry_date` is a `date` column and `today` is a
 *     `YYYY-MM-DD` string, so the SQL comparison and `classifyExpiry`'s
 *     `diffDaysPHT(today, expiry) < 0` cutoff agree with no drift.
 *   - `excludePendingRenewal`: adds `pending_renewal_id IS NULL`, i.e. skip
 *     records already covered by a live renewal submission — the same
 *     exclusion `buildGuardDoc201Summary` and `buildDoc201Slots` apply, just
 *     pushed into the query instead of filtered in JS after the fact.
 *   - `strict`: throw on any chunk's query error instead of dropping that
 *     chunk's rows (a partial read must not look like "no records").
 * A caller that needs the pending ones too (e.g. to render a "renewal
 * pending" badge) must leave `excludePendingRenewal` unset and filter
 * itself, same as before.
 */
export async function getDoc201Records(
  supabase: any,
  employeeIds: string[],
  typeMap: Map<string, Doc201DocKey>,
  opts?: { expiredBefore?: string; excludePendingRenewal?: boolean; strict?: boolean },
): Promise<Doc201Record[]> {
  if (employeeIds.length === 0 || typeMap.size === 0) return []
  const typeIds = [...typeMap.keys()]
  // `strict` (default off, so every other caller keeps the swallow-and-continue read): THROW when any chunk's query errors, for the
  // surfaces that must not read a failed read as "no records" (the chase loaders).
  const readChunks = opts?.strict ? selectInChunksStrict : selectInChunks
  const rows = await readChunks<any>(
    employeeIds,
    (chunk) => {
      let query = supabase
        .from('employee_document_records')
        .select('employee_id, document_type_id, expiry_date, pending_renewal_id')
        .in('employee_id', chunk)
        .in('document_type_id', typeIds)
        .not('expiry_date', 'is', null)
      if (opts?.expiredBefore) query = query.lt('expiry_date', opts.expiredBefore)
      if (opts?.excludePendingRenewal) query = query.is('pending_renewal_id', null)
      return query
    },
  )
  return rows
    .map((r: any) => ({
      employeeId: r.employee_id as string,
      docKey: typeMap.get(r.document_type_id) as Doc201DocKey,
      expiryDate: r.expiry_date as string,
      pendingRenewalId: (r.pending_renewal_id as string | null) ?? null,
    }))
    .filter((r) => !!r.docKey)
}

/**
 * ISO instant for the start of the PHT calendar day `days` ago — the shared
 * lower bound for every doc201 "recently rejected" / "newly renewed"
 * rolling window (documents/page.tsx, DocumentsTab.tsx, expiring-files,
 * the guard role-home fetcher, profile-facts, quick-file). Pass `days: 0`
 * for "since the start of today".
 *
 * Replaces the naive `${date}T00:00:00.000Z` shape those callers used to
 * build by hand: that reads as UTC midnight, which is 08:00 PHT, so it drops
 * the first 8h of the PHT day and bleeds in 8h of the previous one
 * (CLAUDE.md invariant #5). Built on `phtDayBoundsUtc`, the canonical fix.
 */
export function doc201WindowStartIso(days: number): string {
  return phtDayBoundsUtc(addDaysPHT(getRequestTodayPHT(), -days)).gteUtc
}

/** Renewal submissions for the given employees: all 'pending', plus
 *  'rejected' from the last 30 days (the portal shows the reason). Maps
 *  security_license → the 'lesc' grid key. */
export async function getDoc201PendingSubmissions(
  supabase: any,
  employeeIds: string[],
  sinceIsoForRejected: string,
): Promise<Doc201PendingSubmission[]> {
  if (employeeIds.length === 0) return []
  const rows = await selectInChunks<any>(
    employeeIds,
    (chunk) =>
      supabase
        .from('doc201_renewal_submissions')
        .select('id, employee_id, status, old_expiry, proposed_expiry, document_number, file_name, submitted_at, submitted_by, rejected_reason, decided_at, decided_by, document_types!document_type_id(key), employees!employee_id(user_id, linked_user_ids)')
        .in('employee_id', chunk)
        .or(`status.eq.pending,and(status.eq.rejected,decided_at.gte.${sinceIsoForRejected})`),
  )
  // Name the deciding admin so a rejected row tells the supervisor WHO turned
  // it down, not just why — same resolver the admin queue uses. One extra
  // query, and only over the handful of distinct deciders in the batch.
  const nameByUserId = await resolveUserNames(supabase, rows.map((r: any) => r.decided_by))
  return rows.map((r: any) => {
    const key = r.document_types?.key as string
    return {
      id: r.id as string,
      employeeId: r.employee_id as string,
      docKey: (key === 'security_license' ? DOC201_LESC_KEY : key) as Doc201GridKey,
      status: r.status,
      oldExpiry: (r.old_expiry as string | null) ?? null,
      proposedExpiry: r.proposed_expiry as string,
      documentNumber: (r.document_number as string | null) ?? null,
      fileName: (r.file_name as string | null) ?? null,
      submittedAt: r.submitted_at as string,
      rejectedReason: (r.rejected_reason as string | null) ?? null,
      decidedAt: (r.decided_at as string | null) ?? null,
      decidedByName: r.decided_by ? nameByUserId.get(r.decided_by) ?? null : null,
      selfSubmitted: isSelfSubmittedBy(r.submitted_by ?? null, {
        userId: r.employees?.user_id ?? null,
        linkedUserIds: r.employees?.linked_user_ids ?? null,
      }),
    }
  })
}

/** Renewals since `sinceIso` for the given employees: `renewed` events plus hand renewals (a manual edit that moved
 *  an expired document into the future, filtered by the `doc201_is_renewal` computed field). */
export async function getDoc201RenewedEvents(
  supabase: any,
  employeeIds: string[],
  typeMap: Map<string, Doc201GridKey>,
  sinceIso: string,
): Promise<Doc201RenewedEvent[]> {
  if (employeeIds.length === 0 || typeMap.size === 0) return []
  const rows = await selectInChunks<any>(
    employeeIds,
    (chunk) =>
      supabase
        .from('employee_document_events')
        .select('employee_id, document_type_id, kind, old_expiry, new_expiry, created_at, submission_id')
        .in('employee_id', chunk)
        .in('kind', DOC201_RENEWAL_READ_KINDS)
        .eq(DOC201_RENEWAL_FIELD, true)
        .gte('created_at', sinceIso),
  )
  return rows
    .map((r: any) => ({
      employeeId: r.employee_id as string,
      docKey: typeMap.get(r.document_type_id) as Doc201GridKey,
      oldExpiry: (r.old_expiry as string | null) ?? null,
      newExpiry: (r.new_expiry as string | null) ?? null,
      createdAt: r.created_at as string,
      source: renewalSourceOf(r),
    }))
    .filter((r) => !!r.docKey)
}

export type Doc201LastImport = {
  importedAt: string // ISO timestamp
  fileDate: string | null
}

/** Most recent COMMITTED import batch, or null before the first import. A supervisor's download passes the service role
 *  here, so it selects the two dates and nothing else. */
export async function getDoc201LastImport(supabase: any): Promise<Doc201LastImport | null> {
  const { data, error } = await supabase
    .from('doc201_import_batches')
    .select('imported_at, file_date')
    .eq('status', 'committed')
    .not('imported_at', 'is', null)
    .order('imported_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[doc201] getDoc201LastImport read failed', { error })
    return null
  }
  if (!data?.imported_at) return null
  return {
    importedAt: data.imported_at as string,
    fileDate: (data.file_date as string | null) ?? null,
  }
}

/** Per-document-type as-of dates, resolved from the committed import batches.
 *  A 201 export may drop an optional column (APE / Chest PA / LESC), in which
 *  case that type's values are still whatever the last file that DID carry it
 *  wrote — so "last import" is not one date. See ./freshness.
 *
 *  `limit` bounds the lookback: 12 committed batches is ~6 months at the
 *  biweekly cadence, far enough back to find a carrier for any column that a
 *  run of recent exports has dropped. Degrades to the empty state (every asOf
 *  null) on a read error, like the readers above.
 *
 *  The Overview does NOT call this — it already holds the same batches from
 *  getCommittedBatches and runs computeDoc201Freshness on those directly.
 *
 *  A supervisor's page passes the service role here and a batch spans every
 *  site, so only the two `stats` keys freshness needs are selected (column
 *  names and counts), never the whole object. */
export async function getDoc201Freshness(supabase: any, limit = 12): Promise<Doc201Freshness> {
  const { data, error } = await supabase
    .from('doc201_import_batches')
    .select('imported_at, file_date, absent_optional_columns:stats->absentOptionalColumns, per_type:stats->perType')
    .eq('status', 'committed')
    .not('imported_at', 'is', null)
    .order('imported_at', { ascending: false })
    .limit(limit)
  if (error) {
    console.error('[doc201] getDoc201Freshness read failed', { error })
    return computeDoc201Freshness([])
  }
  return computeDoc201Freshness(
    ((data ?? []) as any[]).map((b) => ({
      importDate: phtDateOf(b.imported_at as string),
      fileDate: (b.file_date as string | null) ?? null,
      absentColumns: (b.absent_optional_columns as string[] | null | undefined) ?? null,
      unrecordedColumns: unrecordedColumns({ perType: b.per_type }),
    })),
  )
}
