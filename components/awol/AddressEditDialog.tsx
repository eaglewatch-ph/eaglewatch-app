'use client'
import { TAP_SM, TAP_SLOP_SM } from '@/lib/ui/tap-target'

// Shared "Edit mailing address" dialog for the AWOL Notices Active tab.
// A missing/incomplete address is why a letter's PDF fails to generate; this
// lets the officer fix it in place and re-Generate. Opened from two places:
// the row Actions kebab and the inline address pencil (PR3). Extracted from
// RowActionsMenu so both surfaces share one implementation.

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import {
  updateGuardMailingAddress,
  queueNoticeRemail,
} from '@/app/dashboard/admin/deployment/awol-notices/actions'
import { formatDatePHT } from '@/lib/datetime/pht'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

export type MailingAddress = { street: string; barangay: string; city: string; postalCode: string }

export default function AddressEditDialog({
  open,
  onOpenChange,
  employeeId,
  guardName,
  initial,
  onSaved,
  bounce,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  employeeId: string
  guardName: string
  initial: MailingAddress
  /** Called after a successful save (dialog already closed). Defaults to a
   *  full-page reload — pass this when the caller can refresh in place
   *  instead (e.g. a Server Component route via `router.refresh()`). */
  onSaved?: () => void
  /** When the row's letter bounced (unresolved-returned OR acknowledged, open
   *  case): shows a bounce note + a pre-checked "Queue re-mail after saving"
   *  checkbox. On save success, before onSaved, queues a re-mail for noticeId. */
  bounce?: { noticeId: string; returnedAt: string | null; reason: string | null } | null
}) {
  const [street, setStreet]       = useState(initial.street)
  const [barangay, setBarangay]   = useState(initial.barangay)
  const [city, setCity]           = useState(initial.city)
  const [postalCode, setPostal]   = useState(initial.postalCode)
  const [error, setError]         = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [queueAfter, setQueueAfter] = useState(true)
  const [, startTransition]       = useTransition()
  const safeRefresh = useSafeRefresh()

  // Re-seed from the row each time the dialog OPENS (not whenever `initial` changes) — the component stays mounted, so edits abandoned via Cancel
  // would otherwise reappear, but a recovery refresh after a rejected save (fresh props while the dialog is still open) must not wipe what is
  // being typed or the "may already be saved" text.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setStreet(initial.street)
      setBarangay(initial.barangay)
      setCity(initial.city)
      setPostal(initial.postalCode)
      setError(null)
      setQueueAfter(true)
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (![street, barangay, city, postalCode].some((v) => v.trim())) {
      setError('Enter at least one address line.')
      return
    }
    setError(null)
    setSubmitting(true)
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof updateGuardMailingAddress>>
      try {
        res = await updateGuardMailingAddress({
          employeeId,
          address_street: street,
          address_barangay: barangay,
          address_city: city,
          address_postal_code: postalCode,
        })
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary. A redirect is navigating away; any other rejection may have saved the
        // address with only the response lost: the dialog stays open with what was typed, fixed text, one breadcrumb, one probed refresh (none
        // when signed out: the page read would hit /login).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-address:save')
        setSubmitting(false)
        setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
        if (!isSignedOutRejection(e)) void safeRefresh()
        return
      }
      // The server answered; the action revalidates nothing, so onSaved below is the one repaint (and covers any refresh owed). A returned
      // error runs only a refresh an earlier rejected attempt left owed.
      const owed = noteServerReached()
      if (!res.ok) { setSubmitting(false); setError(res.error); if (owed) void safeRefresh(); return }
      // Save succeeded — keep the button disabled through the queue call so it
      // can't be re-triggered mid-flight (the dialog closes on the success path
      // below anyway, so `submitting` need not be reset here).
      if (bounce && queueAfter) {
        try {
          const r = await queueNoticeRemail(bounce.noticeId)
          if (r.ok) toast.success('Address saved — re-mail queued.')
          else toast.warning(`Address saved, but: ${r.error}`)
        } catch {
          // A THROW (transient network/server error) must not strand the dialog:
          // the address is already saved, so still close + refresh below.
          toast.warning('Address saved, but the re-mail could not be queued — queue it from the Active tab.')
        }
      }
      onOpenChange(false)
      ;(onSaved ?? (() => location.reload()))()
    })
  }

  // Shared by all four address inputs. `TAP_SM` because this dialog is opened
  // from the AWOL Review row, which stacks at `sm`.
  const fieldCls =
    `w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-base sm:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_SM}`

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Edit mailing address</DialogTitle>
          <DialogDescription>
            {guardName}. This updates the guard&rsquo;s record; re-run Generate to rebuild the letter with the corrected address.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3 pt-2">
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Street / unit</label>
            <input value={street} onChange={(e) => setStreet(e.target.value)} className={fieldCls} />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Barangay</label>
            <input value={barangay} onChange={(e) => setBarangay(e.target.value)} className={fieldCls} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">City / municipality</label>
              <input value={city} onChange={(e) => setCity(e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Postal code</label>
              <input value={postalCode} onChange={(e) => setPostal(e.target.value)} className={fieldCls} />
            </div>
          </div>
          {bounce && (
            <>
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-700">
                Last letter to this address bounced
                {bounce.returnedAt ? ` on ${formatDatePHT(bounce.returnedAt)}` : ''}
                {bounce.reason ? `: ${bounce.reason}` : ''}
              </div>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={queueAfter}
                  onChange={(e) => setQueueAfter(e.target.checked)}
                  className={`rounded border-slate-300 ${TAP_SLOP_SM}`}
                />
                Queue re-mail after saving
              </label>
            </>
          )}
          {error && <p className="text-sm text-red-600">{error}</p>}
          <DialogFooter>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className={`inline-flex items-center rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 ${TAP_SM}`}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className={`inline-flex items-center rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 ${TAP_SM}`}
            >
              {submitting ? 'Saving…' : 'Save address'}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
