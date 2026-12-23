'use client'

import { RENEWAL_DELETE_BLOCKED, markerBlocksDelete } from '@/lib/doc201/renewal'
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
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { OctagonAlert } from 'lucide-react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'

const day = (d: string | null) => (d ? <PhtDate ymd={d} /> : '—')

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
  auditMore = false,
  canEdit,
  licenseExpiry,
  licenseGeneration,
  licenseHistory,
}: {
  employeeId: string
  today: string
  documentTypes: DocumentType[]
  records: DocumentRecord[]
  /** The change log (newest first); `null` = the read failed. */
  audit: AuditEntry[] | null
  /** More entries exist than `audit` holds: the log says "Showing the latest N changes." */
  auditMore?: boolean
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

  const isOpening = (r: DocumentRecord) => isPending && openingId === r.id
  const columns: RTColumn<DocumentRecord>[] = [
    { id: 'type', label: 'Document type', card: 'name', render: (r) => <span className="font-medium text-foreground">{typeLabel(r.document_type_id)}</span> },
    { id: 'number', label: 'Number', card: 'code', render: (r) => r.document_number || '—' },
    { id: 'issued', label: 'Issued', tdClassName: 'whitespace-nowrap', render: (r) => day(r.issue_date) },
    {
      id: 'expiry',
      label: 'Expiry',
      card: 'fact',
      render: (r) => (
        <>
          <span className="whitespace-nowrap">{day(r.expiry_date)}</span>
          {licenseMismatch(r) && (
            <div className="mt-0.5 text-xs text-warning-fg">
              Licence on file: {licenseExpiry ? <PhtDate ymd={licenseExpiry} /> : 'none'}
              {canEdit && (
                <button
                  type="button"
                  onClick={() => openSync(r)}
                  disabled={isSyncing}
                  className={cn(TAP_MD, 'ml-2 text-xs text-success-fg hover:underline disabled:opacity-50')}
                >
                  Sync licence from this record
                </button>
              )}
            </div>
          )}
        </>
      ),
    },
    { id: 'status', label: 'Status', card: 'chip', render: (r) => <DaysToExpiryChip expiry={r.expiry_date} today={today} /> },
    {
      id: 'file',
      label: 'File',
      render: (r) =>
        r.file_path ? (
          <button
            type="button"
            onClick={() => openFile(r)}
            disabled={isOpening(r)}
            aria-label="View file"
            className={cn(TAP_MD, 'text-link hover:underline disabled:opacity-50')}
          >
            {isOpening(r) ? 'Opening…' : 'View'}
          </button>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    ...(canEdit
      ? [{
          id: 'actions',
          label: 'Actions',
          cardLabel: '',
          card: 'mainAction',
          pinEnd: '11rem',
          tdClassName: 'whitespace-nowrap text-right',
          render: (r: DocumentRecord) => (
            <span className="inline-flex items-center gap-2">
              <DocumentRecordDialog
                employeeId={employeeId}
                record={r}
                documentTypes={documentTypes}
                licenseExpiry={licenseProp}
                licenseGeneration={licenseGenerationProp}
                trigger={<Button type="button" variant="outline" size="sm" className={TAP_MD}>Edit</Button>}
              />
              {markerBlocksDelete(r.pending_renewal_id, r.pending_renewal_status, r.pending_renewal_claim_id) ? (
                <span className="max-w-[10rem] whitespace-normal text-left text-xs text-muted-foreground">{RENEWAL_DELETE_BLOCKED}</span>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleDelete(r)}
                  disabled={isDeleting && deletingId === r.id}
                  className={cn(TAP_MD, 'text-danger-fg hover:text-danger-fg')}
                >
                  {isDeleting && deletingId === r.id ? 'Deleting…' : 'Delete'}
                </Button>
              )}
            </span>
          ),
        } satisfies RTColumn<DocumentRecord>]
      : []),
  ]
  // ResponsiveTable's thead is uppercase; headers here are sentence case, so every column opts out through thClassName.
  const sentenceCase = columns.map((c) => ({ ...c, thClassName: cn('normal-case tracking-normal', c.thClassName) }))

  return (
    <div className="space-y-4">
      {/* Collapsed by default: the 201 Files checklist above is the working view; this is the record-level Edit / Delete / licence-sync list. */}
      <details className="group">
      <summary className={cn(TAP_MD, 'cursor-pointer rounded-xl border bg-card px-4 py-3 text-sm font-semibold text-foreground')}>
        Edit or delete records ({records.length})
      </summary>
      <section className="mt-2 bg-card border rounded-xl overflow-hidden">
        <header className="px-4 py-3 bg-muted/50 border-b flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            {records.length} document{records.length === 1 ? '' : 's'}
          </h2>
          {canEdit && (
            <div className="flex items-center gap-2">
              <BulkAttachDocumentsDialog
                employeeId={employeeId}
                documentTypes={documentTypes}
                records={records}
                license={licenseExpiry !== undefined && licenseGeneration !== undefined ? { expiry: licenseExpiry, generation: licenseGeneration } : undefined}
                trigger={<Button type="button" variant="outline" size="sm" className={TAP_MD}>Attach scans</Button>}
              />
              <DocumentRecordDialog
                employeeId={employeeId}
                documentTypes={documentTypes}
                licenseExpiry={licenseProp}
                licenseGeneration={licenseGenerationProp}
                trigger={<Button type="button" size="sm" className={TAP_MD}>Add document</Button>}
              />
            </div>
          )}
        </header>

        {!canEdit && (
          <div className="mx-4 mt-3 rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-fg-strong">
            Read-only — your classification can view documents but not edit them.
          </div>
        )}

        {error && (
          <Alert variant="destructive" className="mx-4 mt-3 w-auto">
            <OctagonAlert aria-hidden="true" />
            <AlertDescription className="text-danger-fg">{error}</AlertDescription>
          </Alert>
        )}

        <div className="p-4">
          <ResponsiveTable
            columns={sentenceCase}
            rows={records}
            rowKey={(r) => r.id}
            cardVariant="list"
            emptyState="No documents recorded yet."
          />
        </div>
      </section>
      </details>

      {licenseHistory && <LicenseHistory history={licenseHistory} />}

      <section className="bg-card border rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => setShowAudit((s) => !s)}
          className={cn(TAP_MD, 'w-full px-4 py-3 bg-muted/50 border-b flex items-center justify-between text-left')}
          aria-expanded={showAudit}
        >
          <h2 className="text-sm font-semibold text-foreground">
            Audit history{audit && audit.length ? ` (${audit.length}${auditMore ? '+' : ''})` : ''}
          </h2>
          <span className="text-xs text-muted-foreground">{showAudit ? 'Hide' : 'Show'}</span>
        </button>
        {showAudit && (
          audit === null ? (
            <div className="p-4"><LoadFailedAlert what="the change log" /></div>
          ) : (
            <div className="divide-y">
              {audit.length === 0 && (
                <p className="px-4 py-6 text-center text-sm text-muted-foreground">No audit entries.</p>
              )}
              {audit.map((a) => (
                <div key={a.id} className="px-4 py-2.5 text-sm flex items-start justify-between gap-3">
                  <div>
                    <span className="font-medium text-foreground">{OP_LABEL[a.op] ?? a.op}</span>
                    {a.changed_fields && a.changed_fields.length > 0 && (
                      <span className="ml-2 text-xs text-muted-foreground">{a.changed_fields.join(', ')}</span>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground whitespace-nowrap"><PhtDateTime value={a.changed_at} preset="medium" /></span>
                </div>
              ))}
              {auditMore && (
                <p className="px-4 py-2 text-xs text-muted-foreground">Showing the latest {audit.length} changes.</p>
              )}
            </div>
          )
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
