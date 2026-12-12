// lib/doc201/copy-history.ts
// Server-only loaders of the hard / soft copy HISTORY of one guard: the receipt / promise ledger (doc201_hard_copy_receipts) and the
// scan history (doc201_scan_history), shaped for the profile card (view-models in ./copy-view). Reads go through the caller's session
// client (RLS = edr_read's audience); person names are resolved with a service-role client the CALLER passes in after its own gate.
import 'server-only'

import type { LedgerEntry, ScanHistoryEntry } from '@/lib/doc201/copy-view'

const LEDGER_LIMIT = 400
const HISTORY_LIMIT = 200

async function profileNames(admin: any, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))]
  const out = new Map<string, string>()
  if (unique.length === 0) return out
  const { data, error } = await admin.from('profiles').select('id, full_name').in('id', unique)
  if (error) throw error
  for (const p of data ?? []) if (p.full_name) out.set(p.id, p.full_name)
  return out
}

/** The guard's ledger, newest first, with who / when resolved. `labelFor` maps a doc key to its label. */
export async function loadCopyLedger(
  supabase: any, admin: any, employeeId: string, labelFor: (docKey: string) => string,
): Promise<LedgerEntry[]> {
  const { data, error } = await supabase.from('doc201_hard_copy_receipts')
    .select('id, doc_key, action, clears_id, received_on, note, promise_id, promise_kind, promised_by, collected_on, promiser_role, promiser_employee_id, promiser_user_id, version_check, carried_from_id, for_submission_id, recorded_by, created_at')
    .eq('employee_id', employeeId).order('id', { ascending: false }).limit(LEDGER_LIMIT)
  if (error) throw error
  const rows = (data ?? []) as any[]
  const cleared = new Set<number>(rows.filter((r) => r.clears_id != null).map((r) => Number(r.clears_id)))
  const guardIds = rows.map((r) => r.promiser_employee_id).filter(Boolean)
  const [names, guards] = await Promise.all([
    profileNames(admin, rows.flatMap((r) => [r.recorded_by, r.promiser_user_id])),
    guardIds.length
      ? admin.from('employees').select('id, full_name').in('id', [...new Set(guardIds)]).then((r: any) => { if (r.error) throw r.error; return r.data ?? [] })
      : Promise.resolve([]),
  ])
  const guardName = new Map<string, string>((guards as any[]).map((g) => [g.id, g.full_name]))
  return rows.map((r): LedgerEntry => ({
    id: Number(r.id),
    action: r.action,
    docKey: r.doc_key,
    docLabel: labelFor(r.doc_key),
    lane: r.for_submission_id ? 'pending' : 'current',
    receivedOn: r.received_on ?? null,
    note: r.note ?? null,
    promiseKind: r.promise_kind ?? null,
    promisedBy: r.promised_by ?? null,
    collectedOn: r.collected_on ?? null,
    promiserRole: r.promiser_role ?? null,
    promiserName: r.promiser_user_id ? (names.get(r.promiser_user_id) ?? null) : r.promiser_employee_id ? (guardName.get(r.promiser_employee_id) ?? null) : null,
    recordedByName: names.get(r.recorded_by) ?? null,
    createdAt: r.created_at,
    undone: cleared.has(Number(r.id)),
    carried: r.carried_from_id != null,
    versionCheck: r.version_check ?? null,
    promiseId: r.promise_id ?? null,
  }))
}

/**
 * The guard's scan history, newest first. `describe` maps (doc key, document type id) to the grid key + label (Security License scans belong to the 'lesc' row); `admin` null (the guard viewing their own history) leaves
 * who replaced a scan unresolved: names are an HR detail.
 */
export async function loadScanHistory(
  supabase: any, admin: any | null, employeeId: string, describe: (docKey: string | null, typeId: string | null) => { key: string; label: string },
): Promise<ScanHistoryEntry[]> {
  const { data, error } = await supabase.from('doc201_scan_history')
    .select('id, doc_key, document_type_id, for_expiry, uploaded_at, superseded_at, superseded_by, reason, purge_state, purged_at')
    .eq('employee_id', employeeId).order('id', { ascending: false }).limit(HISTORY_LIMIT)
  if (error) throw error
  const rows = (data ?? []) as any[]
  const names = admin ? await profileNames(admin, rows.map((r) => r.superseded_by)) : new Map<string, string>()
  return rows.map((r): ScanHistoryEntry => {
    const d = describe(r.doc_key ?? null, r.document_type_id ?? null)
    return {
    id: Number(r.id),
    docKey: d.key,
    docLabel: d.label,
    forExpiry: r.for_expiry ?? null,
    uploadedAt: r.uploaded_at ?? null,
    supersededAt: r.superseded_at,
    supersededByName: r.superseded_by ? (names.get(r.superseded_by) ?? null) : null,
    reason: r.reason,
    purgedAt: r.purge_state === 'purged' ? (r.purged_at ?? r.superseded_at) : null,
    purgePending: r.purge_state === 'pending',
    }
  })
}
