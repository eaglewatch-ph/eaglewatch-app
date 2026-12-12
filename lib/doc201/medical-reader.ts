// lib/doc201/medical-reader.ts
//
// The single server-side read of the "medical world state" (APE + Chest PA).
// The weekly digest, the medical dashboard card, the ICS download and the
// capacity planner all consume THIS — no surface re-derives medical counts,
// so the numbers in the email always match the numbers on the screen.
//
// Reads:
//  - doc201_due_by_month RPC (PR2) for per-type overdue / month buckets. It
//    already applies the renewal-aware + active-scope filters in SQL.
//  - v_expiring_document_records for the per-detachment ranking (the RPC does
//    not carry detachment).
//  - doc201_renewal_submissions for the pending-review stats.

import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { monthBoundsPHT, addDaysPHT } from '@/lib/datetime/pht'
import { shapeDueByMonth, monthKeysFrom, type DueByMonthBucket, type DueByMonthData } from './due-by-month'
import { DOC201_MEDICAL_KEYS, type Doc201GridKey } from './expiry'
import { freshnessFor, type DocTypeFreshness } from './freshness'
import { getDoc201Freshness } from './read'
import { isSelfSubmittedBy } from './renewal'

/* eslint-disable @typescript-eslint/no-explicit-any */

const INACTIVE_LIST = `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`

/** How many months of cohorts the ICS feed and capacity planner want. */
export const MEDICAL_HORIZON_MONTHS = 12

export interface MedicalDetachmentRow {
  detachmentId: string | null
  detachmentName: string
  count: number
}

export interface MedicalWorldState {
  today: string
  /** 'YYYY-MM' */
  thisMonth: string
  nextMonth: string
  overdue: DueByMonthBucket
  dueThisMonth: DueByMonthBucket
  dueNextMonth: DueByMonthBucket
  /** All horizon months, zero-filled, medical-only totals. */
  monthlyCohorts: MedicalMonthlyCohort[]
  /** Top detachments by (overdue + due-this-month) medical docs. */
  topDetachments: MedicalDetachmentRow[]
  pendingRenewals: { total: number; selfSubmitted: number }
  /** As-of import behind the APE / Chest PA counts above, per type. Every
   *  count in this object is only as current as the last export that actually
   *  CARRIED that column — a 201 list that drops APE leaves those numbers
   *  stale while the import date advances. Carried here rather than re-read by
   *  each surface so the card, the clinic PDF, the ICS download and the Monday
   *  digest can never state different provenance for the same numbers. */
  medicalFreshness: DocTypeFreshness[]
  /** Headline as-of date of the newest committed import overall (its file
   *  date, else import day — see DataAsOf), for the "behind by" comparison. */
  newestAsOf: string | null
}

/** Sum only the medical keys out of a mixed bucket. */
function medicalTotal(bucket: DueByMonthBucket): number {
  return DOC201_MEDICAL_KEYS.reduce((n, k) => n + (bucket.perType[k] ?? 0), 0)
}

function medicalOnly(bucket: DueByMonthBucket): DueByMonthBucket {
  const perType: DueByMonthBucket['perType'] = {}
  for (const k of DOC201_MEDICAL_KEYS) {
    const n = bucket.perType[k] ?? 0
    if (n > 0) perType[k] = n
  }
  return { total: medicalTotal(bucket), perType }
}

/** All horizon months, zero-filled, medical-only totals (the `monthlyCohorts` shape). */
type MedicalMonthlyCohort = { month: string; count: number; perType: Partial<Record<Doc201GridKey, number>> }

/**
 * The two medical figures the Overview capacity planner needs, derived from an
 * already-shaped due-by-month series (`shapeDueByMonth` / `loadDueByMonth`,
 * horizon MEDICAL_HORIZON_MONTHS). Pure: this is the SAME shaping
 * loadMedicalWorldState applies (it calls this), so a surface that already holds
 * the series gets byte-identical numbers without a second RPC and the three
 * ranking / pending / freshness reads it does not use.
 */
export function medicalCapacityInputs(
  shaped: Pick<DueByMonthData, 'overdue' | 'months'>,
): { overdue: DueByMonthBucket; monthlyCohorts: MedicalMonthlyCohort[] } {
  return {
    overdue: medicalOnly(shaped.overdue),
    monthlyCohorts: shaped.months.map((m) => {
      const med = medicalOnly(m)
      return { month: m.month, count: med.total, perType: med.perType }
    }),
  }
}

/** Medical document_type_ids, keyed for query filters and records deep links. */
export async function medicalTypeIds(
  supabase: any,
): Promise<{ ids: string[]; idByKey: Partial<Record<Doc201GridKey, string>> }> {
  const { data, error } = await supabase
    .from('document_types')
    .select('id, key')
    .in('key', DOC201_MEDICAL_KEYS as unknown as string[])
  if (error) throw new Error(`document_types read failed: ${error.message}`)
  const idByKey: Partial<Record<Doc201GridKey, string>> = {}
  for (const r of data ?? []) idByKey[r.key as Doc201GridKey] = r.id as string
  return { ids: (data ?? []).map((r: any) => r.id as string), idByKey }
}

export async function loadMedicalWorldState(
  supabase: any,
  today: string,
  topN = 5,
): Promise<MedicalWorldState> {
  const thisMonth = today.slice(0, 7)
  const nextMonth = monthKeysFrom(addDaysPHT(`${thisMonth}-01`, 40), 1)[0]

  const [{ data: rpcRows, error: rpcErr }, { ids: typeIds }] = await Promise.all([
    supabase.rpc('doc201_due_by_month', { p_from: today, p_months: MEDICAL_HORIZON_MONTHS }),
    medicalTypeIds(supabase),
  ])
  if (rpcErr) throw new Error(`doc201_due_by_month failed: ${rpcErr.message}`)

  const shaped = shapeDueByMonth(
    (rpcRows ?? []).map((r: any) => ({
      month: r.month, doc_key: r.doc_key, due_count: Number(r.due_count),
    })),
    today,
    MEDICAL_HORIZON_MONTHS,
  )

  const byMonth = new Map(shaped.months.map((m) => [m.month, m]))
  const { overdue, monthlyCohorts } = medicalCapacityInputs(shaped)
  const dueThisMonth = medicalOnly(byMonth.get(thisMonth) ?? { total: 0, perType: {} })
  const dueNextMonth = medicalOnly(byMonth.get(nextMonth) ?? { total: 0, perType: {} })

  const [topDetachments, pendingRenewals, freshness] = await Promise.all([
    loadTopMedicalDetachments(supabase, today, typeIds, topN),
    loadPendingMedicalRenewals(supabase, typeIds),
    getDoc201Freshness(supabase),
  ])

  return {
    today, thisMonth, nextMonth,
    overdue, dueThisMonth, dueNextMonth,
    monthlyCohorts, topDetachments, pendingRenewals,
    medicalFreshness: freshnessFor(freshness, DOC201_MEDICAL_KEYS),
    newestAsOf: freshness.newestData?.asOf ?? null,
  }
}

/**
 * Detachments ranked by (already-overdue + due-this-month) medical docs — the
 * work actually in front of the clinic right now. Reads the flat view because
 * the RPC carries no detachment column.
 */
async function loadTopMedicalDetachments(
  supabase: any,
  today: string,
  typeIds: string[],
  topN: number,
): Promise<MedicalDetachmentRow[]> {
  if (typeIds.length === 0) return []
  const { to: endOfThisMonth } = monthBoundsPHT(today.slice(0, 7))

  const rows = await fetchAllRows<any>(() =>
    supabase
      .from('v_expiring_document_records')
      .select('detachment_id, detachment_name')
      .in('document_type_id', typeIds)
      .not('expiry_date', 'is', null)
      .lt('expiry_date', endOfThisMonth)
      .is('pending_renewal_id', null)
      .not('employee_status', 'in', INACTIVE_LIST),
  )

  const byDet = new Map<string, MedicalDetachmentRow>()
  for (const r of rows) {
    const id = (r.detachment_id as string | null) ?? null
    const key = id ?? '__unassigned__'
    const existing = byDet.get(key)
    if (existing) existing.count += 1
    else byDet.set(key, {
      detachmentId: id,
      detachmentName: (r.detachment_name as string | null) ?? 'Unassigned',
      count: 1,
    })
  }
  return [...byDet.values()]
    .sort((a, b) => b.count - a.count || a.detachmentName.localeCompare(b.detachmentName))
    .slice(0, topN)
}

/**
 * Pending medical renewal submissions, and how many the guard filed for
 * themself. There is no `source` column — self-submission is the established
 * alias match (submitted_by in user_id union linked_user_ids), evaluated in JS
 * from a single embedded read rather than per-row lookups.
 */
async function loadPendingMedicalRenewals(
  supabase: any,
  typeIds: string[],
): Promise<{ total: number; selfSubmitted: number }> {
  if (typeIds.length === 0) return { total: 0, selfSubmitted: 0 }
  const rows = await fetchAllRows<any>(() =>
    supabase
      .from('doc201_renewal_submissions')
      .select('id, submitted_by, employees!employee_id(user_id, linked_user_ids)')
      .eq('status', 'pending')
      .in('document_type_id', typeIds),
  )
  let selfSubmitted = 0
  for (const r of rows) {
    if (isSelfSubmittedBy(r.submitted_by ?? null, {
      userId: r.employees?.user_id ?? null,
      linkedUserIds: r.employees?.linked_user_ids ?? null,
    })) selfSubmitted += 1
  }
  return { total: rows.length, selfSubmitted }
}
