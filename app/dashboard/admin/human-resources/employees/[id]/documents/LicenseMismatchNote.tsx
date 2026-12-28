'use client'

// "Licence on file: <date>" + "Sync licence from this record" for a Security License record, shared by the 201 Files checklist row and the
// Edit / Delete records list. The host renders it for Security License records only; it shows nothing unless the licence is KNOWN, the record
// has an expiry and the two differ.

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { syncLicenseFromRecord } from '@/lib/employees/documents'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function LicenseMismatchNote({
  employeeId, recordId, recordExpiry, licenseExpiry, canEdit, onError,
}: {
  employeeId: string
  recordId: string
  recordExpiry: string | null
  /** The licence expiry on file ('YYYY-MM-DD' | null); `undefined` = unknown (nothing is shown). */
  licenseExpiry: string | null | undefined
  canEdit: boolean
  /** The host shows the failure in its own alert; `null` clears it. */
  onError: (message: string | null) => void
}) {
  const safeRefresh = useSafeRefresh()
  // Its own transition and confirm. The licence value the user was shown is frozen into the target when the button is clicked, so the
  // action's compare-and-swap checks exactly what the dialog said.
  const [isSyncing, startSync] = useTransition()
  const [open, setOpen] = useState(false)
  const [target, setTarget] = useState<{ recordId: string; recordExpiry: string; licenseOnFile: string | null } | null>(null)

  const mismatch = licenseExpiry !== undefined && recordExpiry != null && recordExpiry !== licenseExpiry

  const openSync = () => {
    if (!recordExpiry || licenseExpiry === undefined) return
    onError(null)
    setTarget({ recordId, recordExpiry, licenseOnFile: licenseExpiry })
    setOpen(true)
  }

  const runSync = () => {
    if (!target) return
    const t = target
    startSync(async () => {
      try {
        const result = await syncLicenseFromRecord({
          employeeId, recordId: t.recordId, recordExpiry: t.recordExpiry, expectedLicenseExpiry: t.licenseOnFile,
        })
        noteServerReached() // both branches below refresh
        // The sync is compare-and-swap on the licence value the list showed, so each refresh is awaited inside the sync transition: the lock holds until the refreshed list lands.
        if (!result.ok) {
          onError(result.error)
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
        onError(msg)
        toast.error(msg)
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition: startSync })
      } finally {
        setOpen(false)
      }
    })
  }

  // The dialog stays mounted after the dates match again, so it can close normally.
  return (
    <>
      {mismatch && (
        <span className="mt-0.5 block text-xs text-warning-fg">
          Licence on file: {licenseExpiry ? <PhtDate ymd={licenseExpiry} /> : 'none'}
          {canEdit && (
            <button
              type="button"
              onClick={openSync}
              disabled={isSyncing}
              className={cn(TAP_MD, 'ml-2 text-xs text-success-fg hover:underline disabled:opacity-50')}
            >
              Sync licence from this record
            </button>
          )}
        </span>
      )}
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title={`Set the licence expiry on file from ${target?.licenseOnFile ?? 'none'} to ${target?.recordExpiry ?? ''}?`}
        description={
          target?.licenseOnFile != null && target.recordExpiry < target.licenseOnFile
            ? `This date is EARLIER than the licence on file (${target.licenseOnFile}) — the record may be older than the licence. The change is recorded in the 201 history as edited by hand.`
            : 'The change is recorded in the 201 history as edited by hand.'
        }
        confirmLabel="Sync licence"
        pendingLabel="Syncing…"
        pending={isSyncing}
        onConfirm={runSync}
      />
    </>
  )
}
