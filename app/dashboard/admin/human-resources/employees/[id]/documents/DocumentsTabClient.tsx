'use client'

import { useMemo, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { DocumentRecordDialog } from '@/components/employees/DocumentRecordDialog'
import { BulkAttachDocumentsDialog } from '@/components/employees/BulkAttachDocumentsDialog'
import { DaysToExpiryChip } from '@/components/employees/DaysToExpiryChip'
import {
  deleteDocumentRecord,
  getDocumentSignedUrl,
  syncLicenseFromRecord,
  type DocumentRecord,
} from '@/lib/employees/documents'
import type { DocumentType } from '@/lib/employees/document-types'
import { SECURITY_LICENSE_DOC_KEY } from '@/lib/employees/documents-pure'
import type { AuditEntry, LicenseHistory as LicenseHistoryData } from './queries'
import LicenseHistory from './LicenseHistory'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'

const OP_LABEL: Record<string, string> = {
  insert: 'Added',
  update: 'Edited',
  delete: 'Deleted',
}

export default function DocumentsTabClient({
  employeeId,
  today,
  documentTypes,
  records,
  audit,
  canEdit,
  licenseExpiry,
  licenseGeneration,
  licenseHistory,
}: {
  employeeId: string
  today: string
  documentTypes: DocumentType[]
  records: DocumentRecord[]
  audit: AuditEntry[]
  canEdit: boolean
  /** The employee's licence expiry on file ('YYYY-MM-DD' | null); `undefined` = the employee row was not readable. */
  licenseExpiry?: string | null
  /** The licence version token (employees.license_generation) the Security License scan is stamped for; `undefined` = unknown. */
  licenseGeneration?: string | null
  /** The licence change log (plain data); shown whether or not a Security License record exists. Omitted = no block. */
  licenseHistory?: LicenseHistoryData
}) {
  const licenseProp = licenseExpiry === undefined ? ({ known: false } as const) : ({ known: true, value: licenseExpiry } as const)
  const licenseGenerationProp = licenseGeneration === undefined ? ({ known: false } as const) : ({ known: true, value: licenseGeneration } as const)
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const [deletingId, setDeletingId] = useState<string | null>(null)
  // Delete confirm: its own transition (openFile's shares isPending with nothing it should freeze), and the
  // clicked record kept apart from the open flag so the title does not blank while the dialog fades out.
  const [isDeleting, startDelete] = useTransition()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [target, setTarget] = useState<{ id: string; label: string; isLicense: boolean } | null>(null)
  const [openingId, setOpeningId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showAudit, setShowAudit] = useState(false)
  // "Sync licence from this record": its own transition and confirm. The licence value the user was shown is frozen
  // into the target when the button is clicked, so the action's compare-and-swap checks exactly what the dialog said.
  const [isSyncing, startSync] = useTransition()
  const [syncOpen, setSyncOpen] = useState(false)
  const [syncTarget, setSyncTarget] = useState<{ recordId: string; recordExpiry: string; licenseOnFile: string | null } | null>(null)

  const typeLabel = useMemo(() => {
    const m = new Map<string, string>()
    for (const t of documentTypes) m.set(t.id, t.label)
    return (id: string) => m.get(id) ?? '—'
  }, [documentTypes])

  const openFile = (r: DocumentRecord) => {
    if (!r.file_path) return
    setError(null)
    setOpeningId(r.id)
    startTransition(async () => {
      const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
      try {
        const result = await getDocumentSignedUrl(r.employee_id, r.file_path as string)
        // The server answered: drop a stale connection-lost toast; a read revalidates nothing, so a refresh an earlier rejected delete owed runs now.
        if (noteServerReached()) void safeRefresh()
        setOpeningId(null)
        if (!result.ok) {
          setError(result.error)
          return
        }
        tab.show(result.data?.url, 'Could not open the file — try again.', 'file')
      } catch (e) {
        if (isNextRedirect(e)) throw e
        addBreadcrumbLazy('action.rejected', 'employee-documents:open-file')
        setOpeningId(null)
        setError(actionFailureText(e, 'Could not open the file — check your connection and try again.'))
        // Inside the transition: the probe decides before the row unlocks.
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally { tab.cancel() }
    })
  }

  const handleDelete = (r: DocumentRecord) => {
    setError(null)
    setTarget({
      id: r.id,
      label: typeLabel(r.document_type_id),
      isLicense: documentTypes.find((t) => t.id === r.document_type_id)?.key === SECURITY_LICENSE_DOC_KEY,
    })
    setConfirmOpen(true)
  }

  const runDelete = () => {
    if (!target) return
    const id = target.id
    setDeletingId(id)
    startDelete(async () => {
      try {
        const result = await deleteDocumentRecord(id)
        // The server answered: drop a stale connection-lost toast; the returned error revalidated nothing, so an owed refresh runs for it (the ok path refreshes below).
        const refreshOwed = noteServerReached()
        if (!result.ok) {
          setError(result.error)
          toast.error(result.error)
          if (refreshOwed) await safeRefresh({ startTransition: startDelete })
          return
        }
        toast.success('Document record deleted')
        // deleteDocumentRecord does not revalidatePath (every caller refreshes), so the list needs this. Awaited inside the delete transition: the row stays locked until the refreshed list lands.
        await safeRefresh({ startTransition: startDelete })
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'employee-documents:delete')
        // Fixed text, never e.message ("Failed to fetch", a stale action id). The delete may have landed
        // before the connection dropped, so re-read the list.
        const msg = actionFailureText(e, 'Delete failed — check your connection and try again. It may already be deleted.')
        setError(msg)
        toast.error(msg)
        // Inside the transition that locks the dialog: the lock holds until the probe decides and the refreshed list lands.
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition: startDelete })
      } finally {
        // `deletingId` is left as is: the row's lock is `isDeleting && deletingId === r.id`, so it holds until the refreshed list lands (the awaited
        // refresh runs inside the delete transition) instead of lifting the moment the refresh was issued.
        setConfirmOpen(false)
      }
    })
  }

  const lescTypeId = documentTypes.find((t) => t.key === SECURITY_LICENSE_DOC_KEY)?.id ?? null
  // The record's expiry differs from a KNOWN licence: show the mismatch (and, with edit rights, the sync button).
  const licenseMismatch = (r: DocumentRecord): boolean =>
    licenseExpiry !== undefined && lescTypeId !== null && r.document_type_id === lescTypeId &&
    r.expiry_date != null && r.expiry_date !== licenseExpiry

  const openSync = (r: DocumentRecord) => {
    if (!r.expiry_date || licenseExpiry === undefined) return
    setError(null)
    setSyncTarget({ recordId: r.id, recordExpiry: r.expiry_date, licenseOnFile: licenseExpiry })
    setSyncOpen(true)
  }

  const runSync = () => {
    if (!syncTarget) return
    const t = syncTarget
    startSync(async () => {
      try {
        const result = await syncLicenseFromRecord({
          employeeId, recordId: t.recordId, recordExpiry: t.recordExpiry, expectedLicenseExpiry: t.licenseOnFile,
        })
        noteServerReached() // both branches below refresh
        // The sync is compare-and-swap on the licence value the list showed, so each refresh is awaited inside the sync transition: the lock holds until the refreshed list lands.
        if (!result.ok) {
          setError(result.error)
          toast.error(result.error)
          // A stale-data refusal means the list is out of date; re-read it once.
          await safeRefresh({ startTransition: startSync })
          return
        }
        toast.success(result.data?.synced === false ? 'The licence expiry already matches this record' : 'Licence expiry updated')
        await safeRefresh({ startTransition: startSync })
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'employee-documents:license-sync')
        // Fixed text, never e.message. The sync may have landed before the connection dropped, so re-read the list.
        const msg = actionFailureText(e, 'Sync failed — check your connection and try again. It may already be synced.')
        setError(msg)
        toast.error(msg)
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition: startSync })
      } finally {
        setSyncOpen(false)
      }
    })
  }

  return (
    <div className="space-y-4">
      <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <header className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-gray-800">
            {records.length} document{records.length === 1 ? '' : 's'}
          </h2>
          {canEdit && (
            <div className="flex items-center gap-2">
              <BulkAttachDocumentsDialog
                employeeId={employeeId}
                documentTypes={documentTypes}
                records={records}
                license={licenseExpiry !== undefined && licenseGeneration !== undefined ? { expiry: licenseExpiry, generation: licenseGeneration } : undefined}
                trigger={
                  <button className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50')}>
                    Attach scans
                  </button>
                }
              />
              <DocumentRecordDialog
                employeeId={employeeId}
                documentTypes={documentTypes}
                licenseExpiry={licenseProp}
                licenseGeneration={licenseGenerationProp}
                trigger={
                  <button className={cn(TAP_MD, 'inline-flex items-center rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-700')}>
                    Add document
                  </button>
                }
              />
            </div>
          )}
        </header>

        {!canEdit && (
          <div className="mx-4 mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            Read-only — your classification can view documents but not edit them.
          </div>
        )}

        {error && (
          <div role="alert" className="mx-4 mt-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">
            {error}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs uppercase text-gray-500">
              <tr>
                <th className="text-left px-3 py-2">Document type</th>
                <th className="text-left px-3 py-2">Number</th>
                <th className="text-left px-3 py-2">Issued</th>
                <th className="text-left px-3 py-2">Expiry</th>
                <th className="text-left px-3 py-2">Status</th>
                <th className="text-left px-3 py-2">File</th>
                {canEdit && <th className="w-28 px-3 py-2"></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {records.length === 0 && (
                <tr>
                  <td colSpan={canEdit ? 7 : 6} className="px-3 py-6 text-center text-gray-400">
                    No documents recorded yet.
                  </td>
                </tr>
              )}
              {records.map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2 font-medium text-gray-800">{typeLabel(r.document_type_id)}</td>
                  <td className="px-3 py-2 text-gray-600">{r.document_number || '—'}</td>
                  <td className="px-3 py-2 text-gray-600">{r.issue_date || '—'}</td>
                  <td className="px-3 py-2 text-gray-600">
                    {r.expiry_date || '—'}
                    {licenseMismatch(r) && (
                      <div className="mt-0.5 text-xs text-amber-700">
                        Licence on file: {licenseExpiry ?? 'none'}
                        {canEdit && (
                          <button
                            type="button"
                            onClick={() => openSync(r)}
                            disabled={isSyncing}
                            className={cn(TAP_MD, 'ml-2 text-xs text-green-700 hover:underline disabled:opacity-50')}
                          >
                            Sync licence from this record
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <DaysToExpiryChip expiry={r.expiry_date} today={today} />
                  </td>
                  <td className="px-3 py-2">
                    {r.file_path ? (
                      <button
                        type="button"
                        onClick={() => openFile(r)}
                        disabled={isPending && openingId === r.id}
                        aria-label="View file"
                        className={cn(TAP_MD, 'text-green-700 hover:underline disabled:opacity-50')}
                      >
                        {isPending && openingId === r.id ? 'Opening…' : 'View'}
                      </button>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                  {canEdit && (
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <DocumentRecordDialog
                        employeeId={employeeId}
                        record={r}
                        documentTypes={documentTypes}
                        licenseExpiry={licenseProp}
                        licenseGeneration={licenseGenerationProp}
                        trigger={
                          <button className={cn(TAP_MD, 'rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-700 hover:bg-gray-50')}>
                            Edit
                          </button>
                        }
                      />
                      <button
                        type="button"
                        onClick={() => handleDelete(r)}
                        disabled={isDeleting && deletingId === r.id}
                        className={cn(TAP_MD, 'ml-1.5 rounded-md border border-red-200 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50')}
                      >
                        {isDeleting && deletingId === r.id ? 'Deleting…' : 'Delete'}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {licenseHistory && <LicenseHistory history={licenseHistory} />}

      <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => setShowAudit((s) => !s)}
          className={cn(TAP_MD, 'w-full px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between text-left')}
          aria-expanded={showAudit}
        >
          <h2 className="text-sm font-semibold text-gray-800">
            Audit history{audit.length ? ` (${audit.length})` : ''}
          </h2>
          <span className="text-xs text-gray-500">{showAudit ? 'Hide' : 'Show'}</span>
        </button>
        {showAudit && (
          <div className="divide-y divide-gray-100">
            {audit.length === 0 && (
              <p className="px-4 py-6 text-center text-sm text-gray-400">No audit entries.</p>
            )}
            {audit.map((a) => (
              <div key={a.id} className="px-4 py-2.5 text-sm flex items-start justify-between gap-3">
                <div>
                  <span className="font-medium text-gray-800">{OP_LABEL[a.op] ?? a.op}</span>
                  {a.changed_fields && a.changed_fields.length > 0 && (
                    <span className="ml-2 text-xs text-gray-500">{a.changed_fields.join(', ')}</span>
                  )}
                </div>
                <span className="text-xs text-gray-400 whitespace-nowrap"><PhtDateTime value={a.changed_at} preset="medium" /></span>
              </div>
            ))}
          </div>
        )}
      </section>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Delete this ${target?.label ?? 'document'} record?`}
        description={target?.isLicense ? "This cannot be undone. The employee's licence expiry stays as is." : 'This cannot be undone.'}
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />

      <ConfirmActionDialog
        open={syncOpen}
        onOpenChange={setSyncOpen}
        title={`Set the licence expiry on file from ${syncTarget?.licenseOnFile ?? 'none'} to ${syncTarget?.recordExpiry ?? ''}?`}
        description={
          syncTarget?.licenseOnFile != null && syncTarget.recordExpiry < syncTarget.licenseOnFile
            ? `This date is EARLIER than the licence on file (${syncTarget.licenseOnFile}) — the record may be older than the licence. The change is recorded in the 201 history as edited by hand.`
            : 'The change is recorded in the 201 history as edited by hand.'
        }
        confirmLabel="Sync licence"
        pendingLabel="Syncing…"
        pending={isSyncing}
        onConfirm={runSync}
      />
    </div>
  )
}
