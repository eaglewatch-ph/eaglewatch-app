// app/dashboard/admin/human-resources/employees/[id]/documents/queries.ts
import { createClient } from '@/lib/supabase/server'
import type { Doc201GridKey } from '@/lib/doc201/expiry'
import type { Doc201ProfileEvent } from '@/components/doc201/Doc201ProfilePanel'
import { phtDateOf } from '@/lib/datetime/pht'
import { DOC201_PROFILE_EVENT_CAP, renewalSourceOf } from '@/lib/doc201/renewal-events'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { LICENSE_HISTORY_UNAVAILABLE } from '@/lib/doc201/license-history'
import { readFailed } from '../read-status'

export type AuditEntry = { id: string; op: string; changed_at: string; changed_fields: string[] | null }

/** How many change-log entries the tab shows; the loader reads one more so it can say "the latest 50" only when there are more. */
export const DOCUMENT_AUDIT_CAP = 50

/** The change log, newest first, at most DOCUMENT_AUDIT_CAP entries (`more` = older ones exist). `null` = the read failed: the tab says so, never "No audit entries.". */
export async function listDocumentAudit(employeeId: string): Promise<{ rows: AuditEntry[]; more: boolean } | null> {
  const supabase = await createClient()
  const res = await (supabase as any)
    .from('employee_document_records_audit')
    .select('id, op, changed_at, changed_fields')
    .eq('employee_id', employeeId)
    .order('changed_at', { ascending: false })
    .order('id') // unique tiebreak: one statement can stamp several rows with the same changed_at
    .limit(DOCUMENT_AUDIT_CAP + 1)
  if (readFailed(res)) {
    console.error('[documents] listDocumentAudit', { error: res?.error ?? null })
    return null
  }
  const all = (res.data ?? []) as AuditEntry[]
  return { rows: all.slice(0, DOCUMENT_AUDIT_CAP), more: all.length > DOCUMENT_AUDIT_CAP }
}

export type EmployeeLite = {
  id: string
  fullName: string
  guardCode: string | null
  position: string | null
  detachmentId: string | null
  detachmentName: string | null
  employeeType: string | null
  licenseExpiryDate: string | null
  /** employees.license_generation: the licence version token a Security License scan is stamped for (null = no licence). */
  licenseGeneration?: string | null
}

/** What getEmployeeLite returns when the read itself failed (a missing row is `null`): the tab then says so instead of treating the person as a non-guard. */
export const EMPLOYEE_LITE_READ_ERROR = 'read-error' as const

/** Slim employee row for the 201 Files profile panel — pair with
 *  `detachments!detachment_id(name)` + `.maybeSingle()` (employees has a
 *  second FK, home_detachment_id, so a bare embed would throw PGRST201).
 *  Takes a shared supabase client so the caller can parallelize this with
 *  its other tab fetches on one Promise.all. */
export async function getEmployeeLite(supabase: any, employeeId: string): Promise<EmployeeLite | null | typeof EMPLOYEE_LITE_READ_ERROR> {
  const res = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, position, detachment_id, employee_type, license_expiry_date, license_generation, detachments!detachment_id(name)')
    .eq('id', employeeId)
    .maybeSingle()
  if (readFailed(res)) {
    console.error('[documents] getEmployeeLite', { error: res?.error ?? null })
    return EMPLOYEE_LITE_READ_ERROR
  }
  const data = res.data
  if (!data) return null
  return {
    id: data.id,
    fullName: data.full_name,
    guardCode: data.guard_code ?? null,
    position: data.position ?? null,
    detachmentId: data.detachment_id ?? null,
    detachmentName: data.detachments?.name ?? null,
    employeeType: data.employee_type ?? null,
    licenseExpiryDate: data.license_expiry_date ?? null,
    licenseGeneration: data.license_generation ?? null,
  }
}

/** Import-history events (renewed / newly_expired / new_record) for the
 *  guard profile panel, newest first, capped at 100 (a single guard's
 *  history never realistically approaches that; the list says "Latest 100 entries" at the cap). `null` = the read failed. Takes a shared supabase
 *  client (same rationale as getEmployeeLite). */
export async function getDoc201ProfileEvents(
  supabase: any,
  employeeId: string,
  typeMap: Map<string, Doc201GridKey>,
): Promise<Doc201ProfileEvent[] | null> {
  const res = await (supabase as any)
    .from('employee_document_events')
    .select('id, kind, old_expiry, new_expiry, created_at, document_type_id, submission_id, new_issue_date')
    .eq('employee_id', employeeId)
    .order('created_at', { ascending: false })
    .order('id') // unique tiebreak: manual_edit stamps are strictly increasing per key, but other kinds can tie
    .limit(DOC201_PROFILE_EVENT_CAP)
  if (readFailed(res)) {
    console.error('[doc201] getDoc201ProfileEvents', { error: res?.error ?? null })
    return null
  }
  return (res.data ?? []).map((e: any) => {
    // Fallback (rather than dropping the row) keeps the history complete;
    // warn so a producer change can't silently mislabel a document type.
    const mapped = typeMap.get(e.document_type_id)
    if (!mapped) console.warn('[doc201] unmapped document_type_id', { documentTypeId: e.document_type_id })
    return {
      id: e.id as string,
      kind: e.kind as Doc201ProfileEvent['kind'],
      docKey: (mapped ?? 'nbi_clearance') as Doc201GridKey,
      oldExpiry: (e.old_expiry as string | null) ?? null,
      newExpiry: (e.new_expiry as string | null) ?? null,
      occurredOn: phtDateOf(e.created_at as string),
      source: renewalSourceOf(e),
      newIssueDate: (e.new_issue_date as string | null) ?? null,
    }
  })
}

export type LicenseHistoryRow = {
  /** doc201_license_changes.id (bigint) as text. */
  id: string
  oldExpiry: string | null
  newExpiry: string | null
  writer: string
  ledgerConflicted: boolean
  changedAt: string
  recordedAt: string
}
export type LicenseHistory =
  | { ok: true; rows: LicenseHistoryRow[]; /** Earliest changed_at of the WHOLE log (null = the log is empty): "History since …". */ since: string | null }
  | { ok: false; error: string }

/**
 * The employee's licence change log (doc201_license_changes) newest first, plus the log's earliest changed_at for the footer. Cookie
 * client: RLS decides who may read. Not tied to a Security License record: an employee with a licence and no record still has history.
 * Own `id desc` order with `tiebreak: null` (fetchAllRows would append an ascending id). A failed read says so with a fixed text.
 */
export async function getLicenseHistory(employeeId: string): Promise<LicenseHistory> {
  const supabase = await createClient()
  try {
    const raw = await fetchAllRows<Record<string, unknown>>(
      () => (supabase as any)
        .from('doc201_license_changes')
        .select('id, old_expiry, new_expiry, writer, ledger_conflicted, changed_at, recorded_at')
        .eq('employee_id', employeeId)
        .order('id', { ascending: false }),
      1000,
      { tiebreak: null },
    )
    // The footer's tracking start is its own read: if it fails only the footer is hidden (since: null), never the history block.
    let since: string | null = null
    try {
      const { data: first, error } = await (supabase as any)
        .from('doc201_license_changes')
        .select('changed_at')
        .order('changed_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(1)
      if (error) throw error
      since = ((first as { changed_at: string }[] | null)?.[0]?.changed_at) ?? null
    } catch (error) {
      console.error('[doc201] getLicenseHistory since', { error })
    }
    return {
      ok: true,
      rows: raw.map((r) => ({
        id: String(r.id),
        oldExpiry: (r.old_expiry as string | null) ?? null,
        newExpiry: (r.new_expiry as string | null) ?? null,
        writer: String(r.writer),
        ledgerConflicted: r.ledger_conflicted === true,
        changedAt: r.changed_at as string,
        recordedAt: r.recorded_at as string,
      })),
      since,
    }
  } catch (error) {
    console.error('[doc201] getLicenseHistory', { error })
    return { ok: false, error: LICENSE_HISTORY_UNAVAILABLE }
  }
}

/** Whether the employee holds a detachment_supervisors row (the "supervisor" applies-to of a document type). A failed read is "no": the supervisor-only rows
 *  then do not list, and a record of such a type stays visible under "Other records". */
export async function getIsSupervisor(supabase: any, employeeId: string): Promise<boolean> {
  const res = await (supabase as any).from('detachment_supervisors').select('employee_id').eq('employee_id', employeeId).limit(1)
  if (readFailed(res)) {
    console.error('[documents] getIsSupervisor', { error: res?.error ?? null })
    return false
  }
  return (res.data ?? []).length > 0
}
