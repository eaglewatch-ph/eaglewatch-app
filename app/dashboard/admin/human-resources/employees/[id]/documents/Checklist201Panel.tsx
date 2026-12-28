'use client'

// The 201 Files checklist: every applicable document type as a row (Expiring and Non-expiring tables), "Not on file" for the missing ones, per-row
// View / All versions / Upload (Replace), and a tick-and-download of the chosen scans as one PDF. Plain-data props only (RSC boundary).

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { DocumentRecordDialog } from '@/components/employees/DocumentRecordDialog'
import ScanHistoryPanel from '@/components/doc201/ScanHistoryPanel'
import LicenseMismatchNote from './LicenseMismatchNote'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Panel } from '@/components/ui/panel'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { getDocumentSignedUrl, type DocumentRecord } from '@/lib/employees/documents'
import type { DocumentType } from '@/lib/employees/document-types'
import type { Checklist201, ChecklistRow, ChecklistStatus } from '@/lib/employees/checklist-201'
import { COMBINED_PDF_MAX_FILES } from '@/lib/employees/document-file'
import type { ScanHistoryEntry } from '@/lib/doc201/copy-view'
import { DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import { SECURITY_LICENSE_DOC_KEY } from '@/lib/employees/documents-pure'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { SIGNED_OUT_NOTE, isSignedOutRejection } from '@/lib/auth/signed-out'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type LicenseProp = { known: true; value: string | null } | { known: false }

const TONE: Record<ChecklistStatus, StatusTone> = { not_on_file: 'info', expired: 'danger', expiring_soon: 'warning', valid: 'success', on_file: 'success' }

export default function Checklist201Panel({
  employeeId, checklist, scans, uploads, documentTypes, canEdit, licenseExpiry, licenseGeneration,
}: {
  employeeId: string
  checklist: Checklist201
  /** Previous scans of every document type (newest first as loaded); matched to a row by `docKey`. `null` = the read failed. */
  scans: ScanHistoryEntry[] | null
  /** Who uploaded each current file and when, by record id. `null` = the read failed. */
  uploads: Record<string, { byName: string | null; at: string }> | null
  documentTypes: DocumentType[]
  canEdit: boolean
  licenseExpiry: LicenseProp
  licenseGeneration: LicenseProp
}) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const [openingId, setOpeningId] = useState<string | null>(null)
  const [versionsRow, setVersionsRow] = useState<ChecklistRow | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const { counts } = checklist
  const uploadText = (recordId: string) => {
    const u = uploads?.[recordId]
    return u ? <> · uploaded <PhtDate instant={u.at} />{u.byName ? ` by ${u.byName}` : ''}</> : null
  }
  const scansFor = (row: ChecklistRow) => {
    const key = row.type.key === SECURITY_LICENSE_DOC_KEY ? DOC201_LESC_KEY : row.type.key
    return (scans ?? []).filter((s) => s.docKey === key)
  }

  const openFile = (r: DocumentRecord) => {
    if (!r.file_path) return
    setError(null)
    setOpeningId(r.id)
    startTransition(async () => {
      const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
      try {
        const result = await getDocumentSignedUrl(r.employee_id, r.file_path as string)
        if (noteServerReached()) void safeRefresh()
        setOpeningId(null)
        if (!result.ok) { setError(result.error); return }
        tab.show(result.data?.url, 'Could not open the file — try again.', 'file')
      } catch (e) {
        if (isNextRedirect(e)) throw e
        addBreadcrumbLazy('action.rejected', 'employee-documents:open-file')
        setOpeningId(null)
        setError(actionFailureText(e, 'Could not open the file — check your connection and try again.'))
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally { tab.cancel() }
    })
  }

  const toggle = (id: string, on: boolean) => setSelected((prev) => {
    const next = new Set(prev)
    if (on) next.add(id); else next.delete(id)
    return next
  })
  const withFile = (rows: ChecklistRow[]) => rows.filter((r) => r.hasFile && r.record)
  const setSection = (rows: ChecklistRow[], on: boolean) => setSelected((prev) => {
    const next = new Set(prev)
    for (const r of withFile(rows)) { if (on) next.add(r.record!.id); else next.delete(r.record!.id) }
    return next
  })

  // Only ticks whose row still has a file: a record deleted or cleared since it was ticked has no box left to untick.
  const tickableIds = new Set(withFile([...checklist.expiring, ...checklist.nonExpiring]).map((r) => r.record!.id))
  const chosen = [...selected].filter((id) => tickableIds.has(id))

  const downloadSelected = async () => {
    setError(null)
    setDownloading(true)
    try {
      const res = await fetch(`/dashboard/admin/human-resources/employees/${employeeId}/documents/combined-pdf?ids=${chosen.join(',')}`)
      // An expired session: the route's 401, or the login page a redirect was followed to (which answers 200).
      if (res.status === 401 || res.redirected || (res.ok && !res.headers.get('Content-Type')?.startsWith('application/pdf'))) {
        setError(SIGNED_OUT_NOTE)
        return
      }
      if (!res.ok) {
        setError(res.status === 429 ? 'Too many downloads — wait a minute and try again.' : res.status === 403 ? 'You do not have access to these documents.' : 'Could not build the PDF — try again.')
        return
      }
      const url = URL.createObjectURL(await res.blob())
      const a = document.createElement('a')
      a.href = url
      a.download = '201-files.pdf'
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'employee-documents:combined-pdf')
      setError(actionFailureText(e, 'Could not build the PDF — check your connection and try again.'))
    } finally { setDownloading(false) }
  }

  const tick = (r: ChecklistRow) => (r.hasFile && r.record ? (
    <Checkbox
      className={TAP_SLOP_FIXED_MD}
      checked={selected.has(r.record.id)}
      onCheckedChange={(v) => toggle(r.record!.id, v === true)}
      aria-label={`Select ${r.type.label} for the combined PDF`}
    />
  ) : null)

  const fileCell = (r: ChecklistRow, showMissing = false) => (
    <span className="flex min-w-0 items-start gap-2">
      {tick(r)}
      <span className="min-w-0 break-words">
        <span className="font-medium text-foreground">{r.type.label}</span>
        {r.record && !r.hasFile && <span className="block text-xs text-muted-foreground">Recorded without a scan</span>}
        {r.oldScan && <span className="block text-xs text-warning-fg">Older scan: the details changed after it was uploaded</span>}
        {r.record && r.type.key === SECURITY_LICENSE_DOC_KEY && (
          <LicenseMismatchNote employeeId={employeeId} recordId={r.record.id} recordExpiry={r.record.expiry_date} licenseExpiry={licenseExpiry.known ? licenseExpiry.value : undefined} canEdit={canEdit} onError={setError} />
        )}
        {showMissing && r.status === 'not_on_file' && <span className="mt-1 block"><StatusChip tone="info">Not on file</StatusChip></span>}
      </span>
    </span>
  )

  const actionsCol: RTColumn<ChecklistRow> = {
    id: 'actions',
    label: 'Actions',
    cardLabel: '',
    card: 'mainAction',
    tdClassName: 'whitespace-nowrap',
    render: (r) => {
      const hasVersions = r.hasFile || scansFor(r).length > 0
      return (
        <span className="inline-flex flex-wrap items-center gap-2">
          {r.hasFile && r.record && (
            <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={isPending && openingId === r.record.id} onClick={() => openFile(r.record!)} aria-label={`View ${r.type.label}`}>
              {isPending && openingId === r.record.id ? 'Opening…' : 'View'}
            </Button>
          )}
          {hasVersions && (
            <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setVersionsRow(r)} aria-label={`All versions of ${r.type.label}`}>All versions</Button>
          )}
          {canEdit && (
            <DocumentRecordDialog
              employeeId={employeeId}
              documentTypes={documentTypes}
              record={r.record ?? undefined}
              initialTypeId={r.record ? undefined : r.type.id}
              licenseExpiry={licenseExpiry}
              licenseGeneration={licenseGeneration}
              trigger={<Button type="button" variant="outline" size="sm" className={TAP_MD} aria-label={`${r.hasFile ? 'Replace' : 'Upload'} ${r.type.label}`}>{r.hasFile ? 'Replace' : 'Upload'}</Button>}
            />
          )}
        </span>
      )
    },
  }

  const nameCol: RTColumn<ChecklistRow> = { id: 'file', label: 'File', card: 'name', render: (r) => fileCell(r) }
  const nameColWithMissing: RTColumn<ChecklistRow> = { ...nameCol, render: (r) => fileCell(r, true) }
  const expiringColumns: RTColumn<ChecklistRow>[] = [
    nameCol,
    { id: 'status', label: 'Status', card: 'chip', render: (r) => <StatusChip tone={TONE[r.status]} icon="attention">{r.statusText}</StatusChip> },
    { id: 'expiry', label: 'Expiration date', card: 'fact', tdClassName: 'whitespace-nowrap', render: (r) => (r.expiryDate ? <PhtDate ymd={r.expiryDate} /> : '—') },
    actionsCol,
  ]
  const nonExpiringColumns: RTColumn<ChecklistRow>[] = [
    nameColWithMissing,
    { id: 'status', label: 'Status', card: 'chip', tableHidden: true, render: (r) => <StatusChip tone={TONE[r.status]}>{r.status === 'not_on_file' ? 'Not on file' : 'On file'}</StatusChip> },
    actionsCol,
  ]
  const sentence = (cols: RTColumn<ChecklistRow>[]) => cols.map((c) => ({ ...c, thClassName: cn('normal-case tracking-normal', c.thClassName) }))

  const section = (title: string, rows: ChecklistRow[], columns: RTColumn<ChecklistRow>[]) => {
    const tickable = withFile(rows)
    const allOn = tickable.length > 0 && tickable.every((r) => selected.has(r.record!.id))
    return (
      <Panel title={title} titleAs="h3" className="space-y-3" actions={tickable.length > 0 ? (
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <Checkbox className={TAP_SLOP_FIXED_MD} checked={allOn} onCheckedChange={(v) => setSection(rows, v === true)} aria-label={`Select every ${title.toLowerCase()} file that has a scan`} />
          Select all with a scan
        </label>
      ) : undefined}>
        <ResponsiveTable columns={sentence(columns)} rows={rows} rowKey={(r) => r.type.id} cardVariant="list" emptyState="No document types in this group." />
      </Panel>
    )
  }

  return (
    <div className="space-y-4">
      <Panel
        title="201 Files"
        actions={(
          <Button type="button" size="sm" className={TAP_MD} disabled={chosen.length === 0 || chosen.length > COMBINED_PDF_MAX_FILES || downloading} onClick={() => void downloadSelected()}>
            {downloading ? 'Building PDF…' : `Download selected as one PDF${chosen.length > 0 ? ` (${chosen.length})` : ''}`}
          </Button>
        )}
      >
        <p className="text-sm text-muted-foreground" data-testid="checklist-201-counts">
          {counts.onFile} of {counts.total} on file · {counts.expired} expired · {counts.dueThisMonth} due this month
        </p>
        {chosen.length > COMBINED_PDF_MAX_FILES && (
          <p className="mt-2 text-sm text-warning-fg" role="status">Choose at most {COMBINED_PDF_MAX_FILES} files for one PDF.</p>
        )}
        {error && <p className="mt-2 text-sm text-danger-fg" role="alert">{error}</p>}
      </Panel>

      {section('Expiring', checklist.expiring, expiringColumns)}
      {section('Non-expiring', checklist.nonExpiring, nonExpiringColumns)}

      {checklist.other.length > 0 && (
        <Panel title="Other records" titleAs="h3">
          <p className="mb-2 text-sm text-muted-foreground">Documents on file under a type that is switched off or does not apply to this person.</p>
          <ul className="divide-y">
            {checklist.other.map(({ record, typeLabel }) => (
              <li key={record.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="min-w-0 break-words font-medium text-foreground">{typeLabel}{record.expiry_date && <span className="ml-2 font-normal text-muted-foreground"><PhtDate ymd={record.expiry_date} /></span>}</span>
                {record.file_path && (
                  <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={isPending && openingId === record.id} onClick={() => openFile(record)} aria-label={`View ${typeLabel}`}>
                    {isPending && openingId === record.id ? 'Opening…' : 'View'}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      <Dialog open={versionsRow !== null} onOpenChange={(o) => { if (!o) setVersionsRow(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{versionsRow?.type.label}: all versions</DialogTitle>
            <DialogDescription>The current file, then the scans it replaced, with who uploaded them and when.</DialogDescription>
          </DialogHeader>
          {versionsRow && (
            <div className="space-y-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2">
                <span className="min-w-0 break-words">
                  <span className="font-medium text-foreground">{versionsRow.oldScan ? 'Latest scan (older than the current details)' : 'Current'}</span>
                  {versionsRow.record?.file_name ? ` · ${versionsRow.record.file_name}` : ''}
                  {versionsRow.expiryDate && <> · expiry <PhtDate ymd={versionsRow.expiryDate} /></>}
                  {versionsRow.hasFile && versionsRow.record && uploadText(versionsRow.record.id)}
                </span>
                {versionsRow.hasFile && versionsRow.record
                  ? <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => openFile(versionsRow.record!)}>View</Button>
                  : <span className="text-muted-foreground">No scan attached</span>}
              </div>
              {uploads === null && ((versionsRow.hasFile && versionsRow.record) || scansFor(versionsRow).length > 0) && (
                <p className="text-muted-foreground">Who uploaded these scans could not be loaded — reload to try again.</p>
              )}
              {scans === null
                ? <p className="text-muted-foreground">The earlier versions could not be loaded — reload to try again.</p>
                : scansFor(versionsRow).length === 0
                  ? <p className="text-muted-foreground">No earlier versions.</p>
                  : <ScanHistoryPanel entries={scansFor(versionsRow)} canPurge={canEdit} defaultOpen />}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
