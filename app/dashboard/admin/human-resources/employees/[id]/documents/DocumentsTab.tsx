// app/dashboard/admin/human-resources/employees/[id]/documents/DocumentsTab.tsx
import { listDocumentTypes } from '@/lib/employees/document-types'
import { listEmployeeDocuments } from '@/lib/employees/documents'
import { listDocumentAudit, getEmployeeLite, getDoc201ProfileEvents, getLicenseHistory, getIsSupervisor, EMPLOYEE_LITE_READ_ERROR } from './queries'
import { lastImportDataAsOfLabel } from '@/lib/doc201/freshness-labels'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { createClient } from '@/lib/supabase/server'
import { getDoc201TypeMap, getDoc201EventTypeMap, getDoc201Records, getDoc201LastImport, getDoc201PendingSubmissions, doc201WindowStartIso } from '@/lib/doc201/read'
import { DOC201_EXPIRING_WINDOW_DAYS } from '@/lib/doc201/expiry'
import { buildSingleGuardRow, lescRecords, type Doc201Guard, type GuardDocRow } from '@/lib/doc201/portal-rows'
import { pendingKey } from '@/lib/doc201/renewal'
import Doc201ProfilePanel, { type Doc201ProfileEvent } from '@/components/doc201/Doc201ProfilePanel'
import Doc201CopyCard, { type MismatchInfo } from '@/components/doc201/Doc201CopyCard'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadCopyStatus, loadPromiseDeliveryState } from '@/lib/doc201/copy-status'
import { loadCopyLedger, loadScanHistory, loadScanUploads } from '@/lib/doc201/copy-history'
import { loadMismatchContext } from '@/lib/doc201/promise-mismatch'
import type { CopyStatusRow, PromiseDeliveryRow } from '@/lib/doc201/copy-badges'
import type { LedgerEntry, ScanHistoryEntry } from '@/lib/doc201/copy-view'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import DocumentsTabClient from './DocumentsTabClient'
import Checklist201Panel from './Checklist201Panel'
import { buildChecklist201 } from '@/lib/employees/checklist-201'

export default async function DocumentsTab({ employeeId }: { employeeId: string }) {
  const supabase = await createClient()
  // Fire the type-map fetch alongside the first batch — it doesn't depend on
  // the employee row, so guard profiles save a serial round-trip. Awaited only
  // on the guard path (where its throw stays loud, matching read.ts's
  // hard-dependency design); the no-op catch prevents an unhandled rejection
  // when a non-guard render never awaits it.
  const typeMapPromise = getDoc201TypeMap(supabase)
  typeMapPromise.catch(() => {})
  // History events also carry the Security License type (import / hand edits), which the record map does not know.
  const eventTypeMapPromise = getDoc201EventTypeMap(supabase)
  eventTypeMapPromise.catch(() => {})
  const [allTypes, records, audit, gate, empRead, licenseHistory, isSupervisor, uploads] = await Promise.all([
    // Inactive types too: "Other records" names them.
    listDocumentTypes({ includeInactive: true }),
    // listEmployeeDocuments throws on a read error (Expiring Files relies on that): catch it here so a bad read shows an alert in this tab, not the admin error page.
    listEmployeeDocuments(employeeId).catch((error) => {
      console.error('[documents] listEmployeeDocuments', { error })
      return null
    }),
    listDocumentAudit(employeeId),
    requireDocumentEdit(),
    getEmployeeLite(supabase, employeeId),
    getLicenseHistory(employeeId),
    getIsSupervisor(supabase, employeeId),
    // Who uploaded each scan. null = could not be read: the dialog says so and everything else still shows.
    (async () => loadScanUploads(supabase, createAdminClient(), employeeId))().catch((error) => {
      console.error('[documents] loadScanUploads', { error })
      return null
    }),
  ])

  const types = allTypes.filter((t) => t.is_active !== false)

  // A failed employee read is not "not a guard": the 201 panels are replaced by an alert instead of silently vanishing.
  const empReadFailed = empRead === EMPLOYEE_LITE_READ_ERROR
  const emp = empRead === EMPLOYEE_LITE_READ_ERROR ? null : empRead
  const isGuard = emp?.employeeType === 'guard'
  const today = getRequestTodayPHT()

  let doc201Row: GuardDocRow | null = null
  let doc201Events: Doc201ProfileEvent[] | null = []
  let dataAsOfLabel: string | null = null
  let pendingKeys: string[] = []
  let doc201ReadFailed = false

  if (isGuard && emp) {
    const [typeMap, eventTypeMap] = await Promise.all([typeMapPromise, eventTypeMapPromise])
    // Recently-rejected submissions show for 30 days (same window as the
    // supervisor portal) — but only 'pending' ones badge a cell below, so
    // this bound is otherwise inert (kept PHT-correct anyway for consistency
    // with the rest of the doc201 family).
    const rejectedSinceIso = doc201WindowStartIso(DOC201_EXPIRING_WINDOW_DAYS)
    const [doc201Records, events, lastImport, pendingSubs] = await Promise.all([
      // strict: a read that could not load must not come back as [] (that paints "No 201 document records" / "Missing"); the grid is replaced by an alert below.
      getDoc201Records(supabase, [emp.id], typeMap, { strict: true }).catch((error) => {
        console.error('[documents] getDoc201Records', { error })
        return null
      }),
      getDoc201ProfileEvents(supabase, emp.id, eventTypeMap),
      getDoc201LastImport(supabase),
      getDoc201PendingSubmissions(supabase, [emp.id], rejectedSinceIso),
    ])
    // CRITICAL: only 'pending' submissions badge a cell — the reader also
    // returns recently-rejected rows for context, and those must NOT flag a
    // cell as pending (the guard needs to resubmit, not wait).
    doc201ReadFailed = doc201Records === null
    pendingKeys = pendingSubs
      .filter((s) => s.status === 'pending')
      .map((s) => pendingKey(s.employeeId, s.docKey))
    const guard: Doc201Guard = {
      id: emp.id,
      fullName: emp.fullName,
      guardCode: emp.guardCode,
      position: emp.position,
      employeeType: emp.employeeType,
      detachmentId: emp.detachmentId ?? '',
      detachmentName: emp.detachmentName,
    }
    const withLesc = [
      ...(doc201Records ?? []),
      ...lescRecords([{ id: emp.id, licenseExpiryDate: emp.licenseExpiryDate }]),
    ]
    doc201Row = buildSingleGuardRow(guard, withLesc, today)
    doc201Events = events
    // Same "Data as of <export date> · imported <day>" basis as every other 201 surface (#1763).
    dataAsOfLabel = lastImportDataAsOfLabel(lastImport)
  }

  // Hard / soft copy card (T9a). A failed read shows a muted note, never a card that reads "missing" for everything.
  let copy: {
    rows: CopyStatusRow[]; ledger: LedgerEntry[]; scans: ScanHistoryEntry[]
    delivery: Record<string, PromiseDeliveryRow>; mismatch: Record<string, MismatchInfo>
  } | null = null
  let copyUnavailable = false
  if (isGuard && emp) {
    try {
      const admin = createAdminClient()
      const rows = await loadCopyStatus(supabase, { today, employeeIds: [emp.id], limit: 100, wholeFile: true })
      const labels = new Map(rows.map((r) => [r.doc_key, r.doc_label ?? r.doc_key]))
      const typeById = new Map(types.map((t) => [t.id, t]))
      const [ledger, scans, deliveryMap, mismatchMap] = await Promise.all([
        loadCopyLedger(supabase, admin, emp.id, (k) => labels.get(k) ?? k),
        loadScanHistory(supabase, admin, emp.id, (docKey, typeId) => {
          const raw = docKey ?? (typeId ? typeById.get(typeId)?.key : null) ?? ''
          const key = raw === 'security_license' ? 'lesc' : raw
          return { key, label: labels.get(key) ?? typeById.get(typeId ?? '')?.label ?? key }
        }, uploads ?? undefined),
        loadPromiseDeliveryState(supabase, rows.map((r) => r.promise_id).filter((x): x is string => !!x)),
        loadMismatchContext(supabase, rows.filter((r) => r.promise_version_check === 'mismatch' && r.promise_ledger_id != null).map((r) => Number(r.promise_ledger_id))),
      ])
      copy = {
        rows, ledger, scans,
        delivery: Object.fromEntries(deliveryMap),
        mismatch: Object.fromEntries([...mismatchMap].map(([id, c]) => [String(id), { submittedAt: c.submittedAt, promisedExpiry: c.promisedExpiry }])),
      }
    } catch {
      copyUnavailable = true
    }
  }
  const licenseType = types.find((t) => t.key === 'security_license')

  // The 201 Files checklist: every applicable type, plus the earlier versions of each scan (already loaded for a guard's copy card; read here otherwise).
  const checklist = records === null ? null : buildChecklist201(allTypes, records, { isSupervisor, licenseExpiry: emp?.licenseExpiryDate ?? null, licenseGeneration: emp ? (emp.licenseGeneration ?? null) : undefined }, today)
  let versionScans: ScanHistoryEntry[] | null = copy?.scans ?? null
  if (!copy && records !== null) {
    try {
      const typeById = new Map(types.map((t) => [t.id, t]))
      versionScans = await loadScanHistory(supabase, createAdminClient(), employeeId, (docKey, typeId) => {
        const raw = docKey ?? (typeId ? typeById.get(typeId)?.key : null) ?? ''
        const key = raw === 'security_license' ? 'lesc' : raw
        return { key, label: typeById.get(typeId ?? '')?.label ?? key }
      }, uploads ?? undefined)
    } catch (error) {
      console.error('[documents] loadScanHistory', { error })
      versionScans = null
    }
  }

  // Only the CURRENT files' uploads go to the client, keyed by record id (never the paths of replaced scans).
  const currentUploads = uploads && Object.fromEntries((records ?? []).flatMap((r) => {
    const upload = r.file_path ? uploads.get(r.file_path) : undefined
    return upload ? [[r.id, upload] as const] : []
  }))

  return (
    <div className="space-y-4">
      {empReadFailed && <LoadFailedAlert what="the 201 file details" />}
      {checklist && (
        <Checklist201Panel
          employeeId={employeeId}
          checklist={checklist}
          scans={versionScans}
          uploads={currentUploads}
          documentTypes={types}
          canEdit={gate.ok}
          licenseExpiry={emp ? { known: true, value: emp.licenseExpiryDate } : { known: false }}
          licenseGeneration={emp ? { known: true, value: emp.licenseGeneration ?? null } : { known: false }}
        />
      )}
      {/* Records failed but history loaded: the panel stays (alert in place of the grid) so the history is not lost. */}
      {isGuard && doc201ReadFailed && doc201Events === null && <LoadFailedAlert what="the 201 files" />}
      {isGuard && (!doc201ReadFailed || doc201Events !== null) && (
        <Doc201ProfilePanel row={doc201Row} events={doc201Events} dataAsOfLabel={dataAsOfLabel} pendingKeys={pendingKeys} recordsFailed={doc201ReadFailed} />
      )}
      {isGuard && emp && copy && (
        <Doc201CopyCard
          employeeId={emp.id} guardName={emp.fullName} today={today} rows={copy.rows} ledger={copy.ledger} scans={copy.scans}
          delivery={copy.delivery} mismatch={copy.mismatch} canEdit={gate.ok}
          license={emp.licenseExpiryDate ? { typeId: licenseType?.id ?? null, expiry: emp.licenseExpiryDate, generation: emp.licenseGeneration ?? null } : null}
        />
      )}
      {isGuard && copyUnavailable && (
        <p className="rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-fg-strong" role="status">
          The hard / soft copy status could not be loaded — reload to try again.
        </p>
      )}
      {records === null ? (
        <LoadFailedAlert what="the documents" />
      ) : (
        <DocumentsTabClient
          employeeId={employeeId}
          today={today}
          documentTypes={types}
          records={records}
          audit={audit ? audit.rows : null}
          auditMore={audit?.more ?? false}
          canEdit={gate.ok}
          licenseExpiry={emp ? emp.licenseExpiryDate : undefined}
          licenseGeneration={emp ? (emp.licenseGeneration ?? null) : undefined}
          licenseHistory={licenseHistory}
        />
      )}
    </div>
  )
}
