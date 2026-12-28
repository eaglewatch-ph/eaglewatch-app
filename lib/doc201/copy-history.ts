// lib/doc201/copy-history.ts
// Server-only loaders of the hard / soft copy HISTORY of one guard: the receipt / promise ledger (doc201_hard_copy_receipts) and the
// scan history (doc201_scan_history), shaped for the profile card (view-models in ./copy-view). Reads go through the caller's session
// client (RLS = edr_read's audience), and who uploaded each scan file (from the records' audit trail); person names are resolved with a service-role client the CALLER passes in after its own gate.
import 'server-only'

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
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

export type ScanUpload = { byName: string | null; at: string }

/**
 * Who first put each scan file on the guard's records, keyed by storage path (server only: paths of replaced scans never reach the client).
 * The first audit row that wrote a path is its upload (a path can be re-attached later); the actor is changed_by, else the saved updated_by
 * (a service-role write has no auth.uid()). A renewal approval copies the sent scan to a new path under the APPROVER's name, so the
 * submission-sourced event written in that same transaction (same now()) names the person who sent it, and wins.
 */
export async function loadScanUploads(supabase: any, admin: any, employeeId: string): Promise<Map<string, ScanUpload>> {
  // Audit rows first, then events (never in parallel): an approval writes both in one transaction, so every write already read has its event.
  const writes = await fetchAllRows<any>(() => supabase.from('employee_document_records_audit')
    .select('op, changed_at, changed_by, changed_fields, file_path:new_row->>file_path, updated_by:new_row->>updated_by, document_type_id:new_row->>document_type_id')
    .eq('employee_id', employeeId).order('changed_at', { ascending: true }))
  const renewals = await fetchAllRows<any>(() => supabase.from('employee_document_events')
    .select('created_at, document_type_id, submission:doc201_renewal_submissions!submission_id(submitted_by, submitted_at)')
    .eq('employee_id', employeeId).not('submission_id', 'is', null))
  const sent = new Map<string, any>(renewals.filter((e) => e.submission).map((e) => [`${e.document_type_id} ${e.created_at}`, e.submission]))
  const first = new Map<string, { by: string | null; at: string }>()
  for (const w of writes) {
    const wroteFile = w.op === 'insert' || (w.op === 'update' && !!w.changed_fields?.includes('file_path'))
    if (!wroteFile || !w.file_path || first.has(w.file_path)) continue
    const s = sent.get(`${w.document_type_id} ${w.changed_at}`)
    first.set(w.file_path, s ? { by: s.submitted_by, at: s.submitted_at } : { by: w.changed_by ?? w.updated_by ?? null, at: w.changed_at })
  }
  const names = await profileNames(admin, [...first.values()].map((v) => v.by))
  return new Map([...first].map(([path, v]) => [path, { byName: (v.by && names.get(v.by)) || null, at: v.at }]))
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
 * who replaced a scan unresolved: names are an HR detail. `uploads` (loadScanUploads, HR surfaces only) says who sent each scan and when.
 */
export async function loadScanHistory(
  supabase: any, admin: any | null, employeeId: string, describe: (docKey: string | null, typeId: string | null) => { key: string; label: string },
  uploads?: Map<string, ScanUpload>,
): Promise<ScanHistoryEntry[]> {
  const { data, error } = await supabase.from('doc201_scan_history')
    .select('id, doc_key, document_type_id, file_path, for_expiry, uploaded_at, superseded_at, superseded_by, reason, purge_state, purged_at')
    .eq('employee_id', employeeId).order('id', { ascending: false }).limit(HISTORY_LIMIT)
  if (error) throw error
  const rows = (data ?? []) as any[]
  const names = admin ? await profileNames(admin, rows.map((r) => r.superseded_by)) : new Map<string, string>()
  return rows.map((r): ScanHistoryEntry => {
    const d = describe(r.doc_key ?? null, r.document_type_id ?? null)
    const upload = uploads?.get(r.file_path)
    return {
    id: Number(r.id),
    docKey: d.key,
    docLabel: d.label,
    forExpiry: r.for_expiry ?? null,
    uploadedAt: upload?.at ?? r.uploaded_at ?? null,
    uploadedByName: upload?.byName ?? null,
    supersededAt: r.superseded_at,
    supersededByName: r.superseded_by ? (names.get(r.superseded_by) ?? null) : null,
    reason: r.reason,
    purgedAt: r.purge_state === 'purged' ? (r.purged_at ?? r.superseded_at) : null,
    purgePending: r.purge_state === 'pending',
    }
  })
}
