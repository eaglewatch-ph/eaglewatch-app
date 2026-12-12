'use client'

// Per-guard "Attach" entry point for the Expiring Files queue.
//
// The queue is where an admin actually sits with a guard's folder of renewals —
// it is the screen that told them the documents were expiring. Sending them to
// the employee profile to attach the scans, one dialog per document, is the
// long way round.
//
// The bulk dialog needs the guard's EXISTING document records to decide
// attach-vs-create per file, and the queue row carries only its own single
// record (a row is one guard + one document type). Rather than making the
// server page fetch every visible guard's full document set on every render —
// paid by everyone, used by almost nobody — this loads them on click and then
// opens the dialog.

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { BulkAttachDocumentsDialog } from '@/components/employees/BulkAttachDocumentsDialog'
import { getEmployeeLicenseState, listEmployeeDocuments, type DocumentRecord } from '@/lib/employees/documents'
import type { DocumentType } from '@/lib/employees/document-types'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { actionFailureText } from '@/lib/ui/failure-text'

// Two modes: its own button (default), or controlled (`requested` + `onClose`, no button rendered) so an "Action ···" menu item can start the
// same fresh read and open the same dialog. A failed read in controlled mode toasts (there is no button to hang the message on).
export function AttachScansButton({
  employeeId,
  employeeName,
  documentTypes,
  className,
  label = 'Attach',
  variant = 'outline',
  requested,
  onClose,
  onBusy,
}: {
  employeeId: string
  employeeName: string
  documentTypes: DocumentType[]
  className?: string
  label?: string
  variant?: 'default' | 'outline'
  /** Controlled mode: true starts the read and opens the dialog. Pair with `onClose`. */
  requested?: boolean
  /** Controlled mode: called when the dialog closes or the read fails (the caller resets `requested`). */
  onClose?: () => void
  /** Controlled mode: true while the fresh read runs (the caller shows "Opening…"). */
  onBusy?: (busy: boolean) => void
}) {
  const controlled = requested !== undefined
  const [open, setOpen] = useState(false)
  const [records, setRecords] = useState<DocumentRecord[] | null>(null)
  // The licence the Security License row's scan is for (expiry + version token), read with the records. Unknown (a failed read) = the
  // dialog's Security License row takes the plain record path.
  const [license, setLicense] = useState<{ expiry: string | null; generation: string | null } | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const onClick = useCallback(async () => {
    setError(null)
    // Records are re-read on every open: an attach in a previous open (or by
    // another admin working the same queue) changes attach-vs-create.
    setLoading(true)
    try {
      const [recs, lic] = await Promise.all([listEmployeeDocuments(employeeId), getEmployeeLicenseState(employeeId)])
      setLicense(lic.ok && lic.data ? { expiry: lic.data.licenseExpiry, generation: lic.data.licenseGeneration } : undefined)
      setRecords(recs)
      setOpen(true)
    } catch (e) {
      const text = actionFailureText(e, 'Could not load this guard’s documents.')
      if (controlled) { toast.error(text); onClose?.() } else setError(text)
    } finally {
      setLoading(false)
    }
  }, [employeeId, controlled, onClose])

  useEffect(() => { if (requested) void onClick() }, [requested, onClick])
  useEffect(() => { onBusy?.(loading) }, [loading, onBusy])

  return (
    <>
      {!controlled && (
        <Button
          type="button"
          variant={variant}
          size="xs"
          onClick={onClick}
          disabled={loading}
          title={`Attach scanned documents for ${employeeName}`}
          className={cn(TAP_MD, className)}
        >
          {loading ? 'Opening…' : label}
        </Button>
      )}
      {error && <span className="ml-1 text-xs text-danger-fg" role="alert">{error}</span>}
      {records && (
        <BulkAttachDocumentsDialog
          employeeId={employeeId}
          documentTypes={documentTypes}
          records={records}
          license={license}
          open={open}
          onOpenChange={(o) => { setOpen(o); if (!o) onClose?.() }}
        />
      )}
    </>
  )
}
