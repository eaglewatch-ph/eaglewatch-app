// lib/doc201/guard-nudge.ts
//
// Guard expiry nudge (spec §4): portal-linked employees with an expired or
// expiring-soon 201 doc that has NO pending renewal get ONE aggregated
// personal notification per firing, then go quiet for 14 days (stamped on
// employee_document_records.guard_last_nudged_at — deliberately separate
// from reminded_thresholds, which belongs to the supervisor reminder
// program). LESC is EXCLUDED here: it is owned by the licence notice sweep
// (lib/doc201/licence-notice-sweep.ts), which warns the guard and their
// supervisor on its own weekly cadence, so a nudge from this file too would
// be a second sender.
// Pure decision here; the DB runner lives below a server-only guard.
import 'server-only'

import { classifyExpiry } from './expiry'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'

export const GUARD_NUDGE_RENUDGE_DAYS = 14

export type GuardNudgeRecord = {
  recordId: string
  employeeId: string
  docLabel: string
  expiryDate: string | null
  pendingRenewalId: string | null
  lastNudgedAt: string | null // ISO timestamptz
  userIds: string[]           // subject's user_id + linked_user_ids, deduped
}

export type GuardNudge = {
  userIds: string[]
  expiredCount: number
  expiringCount: number
  docLabels: string[]
  recordIds: string[]
}

/**
 * The register rows the nudge may count, shaped for decideGuardNudges. Security License and the resignation letter are NEVER nudged (the licence
 * notice sweep owns the first; the letter's date is a last working day, not an expiry), and inactive guards are left out.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toGuardNudgeRecords(data: any[], INACTIVE: ReadonlySet<string>): GuardNudgeRecord[] {
  return data
    // LESC exclusion (see file header; the licence notice sweep owns it): security_license is the one
    // document_types row whose employee_document_records entry can carry a
    // real expiry_date without going through the normal import/renewal path
    // most other types do — the doc201_apply_renewal RPC dual-writes it
    // (record + employees.license_expiry_date) on every LESC renewal
    // approval. Excluding by key here (not just by omitting a date filter)
    // means a guard who renews LESC once digitally and then lets the NEXT
    // cycle lapse still won't get nudged — matching "LESC excluded"
    // as a hard rule, not an incidental one.
    .filter((r) => r.document_types?.key !== 'security_license')
    // a resignation letter's date is the last working day, not an expiry: never a guard "expiring" nudge (#2607)
    .filter((r) => r.document_types?.key !== RESIGNATION_LETTER_DOC_KEY)
    .filter((r) => !INACTIVE.has(r.employees?.status))
    .map((r) => ({
      recordId: r.id,
      employeeId: r.employee_id,
      docLabel: r.document_types?.label ?? 'Document',
      expiryDate: r.expiry_date,
      pendingRenewalId: r.pending_renewal_id ?? null,
      lastNudgedAt: r.guard_last_nudged_at ?? null,
      userIds: [...new Set([r.employees?.user_id, ...((r.employees?.linked_user_ids as string[] | null) ?? [])])]
        .filter((x): x is string => typeof x === 'string'),
    }))
}

/** One aggregated nudge per employee; only ELIGIBLE records count and get
 *  stamped (a doc still in its 14-day cooldown neither re-fires nor blocks a
 *  newly-eligible sibling doc). */
export function decideGuardNudges(
  records: GuardNudgeRecord[],
  today: string,
): Map<string, GuardNudge> {
  const out = new Map<string, GuardNudge>()
  for (const r of records) {
    if (!r.expiryDate) continue
    if (r.pendingRenewalId != null) continue
    if (r.userIds.length === 0) continue
    const state = classifyExpiry(r.expiryDate, today)
    if (state === 'ok') continue
    if (r.lastNudgedAt != null && diffDaysPHT(phtDateOf(r.lastNudgedAt), today) < GUARD_NUDGE_RENUDGE_DAYS) continue
    const entry = out.get(r.employeeId) ?? { userIds: r.userIds, expiredCount: 0, expiringCount: 0, docLabels: [], recordIds: [] }
    if (state === 'expired') entry.expiredCount += 1
    else entry.expiringCount += 1
    entry.docLabels.push(r.docLabel)
    entry.recordIds.push(r.recordId)
    out.set(r.employeeId, entry)
  }
  return out
}

// ---------------------------------------------------------------------------
// Runner (server-only imports below — keep the pure part above import-clean
// for tests). Follows document-reminder-sweep's shape: load → pure decide →
// gated inserts → stamp.
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { isKindDisabled } from '@/lib/notifications/dispatch'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { RESIGNATION_LETTER_DOC_KEY } from '@/lib/employees/documents-pure'

export type GuardNudgeResult = { candidates: number; nudgedGuards: number; errors: number }

export async function runGuardDocNudge(): Promise<GuardNudgeResult> {
  if (await isKindDisabled('personal', 'doc201_renewal.expiry_nudge')) {
    return { candidates: 0, nudgedGuards: 0, errors: 0 }
  }
  const admin = createAdminClient()
  const today = todayPHT()
  const INACTIVE = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await fetchAllRows<any>(() => (admin as any)
    .from('employee_document_records')
    .select(`id, employee_id, expiry_date, pending_renewal_id, guard_last_nudged_at,
             document_types!document_type_id(key, label),
             employees!employee_id(status, user_id, linked_user_ids)`)
    .not('expiry_date', 'is', null)
    // Matches document-reminder-sweep's own load scope — cuts the row count
    // before it ever reaches decideGuardNudges (which re-checks this too, so
    // it's belt-and-suspenders, not the only guard).
    .is('pending_renewal_id', null))

  const records = toGuardNudgeRecords(data as any[], INACTIVE)

  const nudges = decideGuardNudges(records, today)
  const now = new Date().toISOString()
  let nudgedGuards = 0
  let errors = 0
  for (const [employeeId, n] of nudges) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: insErr } = await (admin as any).from('notifications').insert(
        n.userIds.map((uid) => ({
          recipient_id: uid,
          kind: 'doc201_renewal.expiry_nudge',
          payload: { expired_count: n.expiredCount, expiring_count: n.expiringCount, doc_labels: n.docLabels.slice(0, 5) },
        })),
      )
      if (insErr) throw insErr
      // Stamp AFTER a successful insert — a failed guard retries tomorrow.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: stampErr } = await (admin as any).from('employee_document_records')
        .update({ guard_last_nudged_at: now }).in('id', n.recordIds)
      if (stampErr) throw stampErr
      nudgedGuards++
    } catch (e) {
      errors++
      console.error('[guard-doc-nudge] guard failed', { employeeId, recordIds: n.recordIds, error: e })
    }
  }
  return { candidates: nudges.size, nudgedGuards, errors }
}
