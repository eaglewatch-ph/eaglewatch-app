'use client'

// The supervisors' portal DMC: "Confirm N clean" per site and per day, and the one dialog both open (#535).
import { useRef, useTransition } from 'react'
import { Check } from 'lucide-react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { confirmCleanDtrEntries } from '@/lib/dtr-actions'
import { MAX_CLEAN_CONFIRM, type CleanEntry } from '@/lib/dmc/clean-cell'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

export type CleanRequest = {
  open: boolean
  site: string
  /** The day or period asked about, as shown. */
  when: string
  /** All its clean entries, in date order. */
  entries: CleanEntry[]
  /** Its unconfirmed entries that stay as they are. */
  others: number
}

const entriesText = (n: number) => `${n} ${n === 1 ? 'entry' : 'entries'}`

export function ConfirmCleanSiteButton({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <Button type="button" variant="outline" size="xs" className={TAP_MD} onClick={onClick}>
      <Check aria-hidden />
      Confirm {count} clean
    </Button>
  )
}

export function ConfirmCleanDayButton({ date, count, onClick }: { date: string; count: number; onClick: () => void }) {
  const label = `Confirm ${count} clean ${count === 1 ? 'entry' : 'entries'} on ${formatShortDatePHT(date)}`
  return (
    <Button type="button" variant="outline" size="xs" className={`${TAP_ICON_MD} gap-0.5 px-1 tabular-nums has-[>svg]:px-1`} aria-label={label} title={label} onClick={onClick}>
      <Check aria-hidden />
      {count}
    </Button>
  )
}

export function ConfirmCleanDialog({ request, path, onClose }: { request: CleanRequest | null; path: string; onClose: () => void }) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  // `pending` only disables the button on the next render: the ref stops a second press in the same one.
  const busy = useRef(false)
  const total = request?.entries.length ?? 0
  const sending = Math.min(total, MAX_CLEAN_CONFIRM)

  function run() {
    if (busy.current || !request) return
    busy.current = true
    const entries = request.entries.slice(0, MAX_CLEAN_CONFIRM)
    startTransition(async () => {
      try {
        const res = await confirmCleanDtrEntries({ entries, path })
        noteServerReached()
        if ('error' in res) {
          toast.error(res.error)
          await safeRefresh({ startTransition })
        } else {
          // No refresh: the action revalidated the page, so its response already carries the new grid.
          const { confirmed, skipped } = res.data
          const left = `${skipped} ${skipped === 1 ? 'was left as it is' : 'were left as they are'}: changed, locked or could not be checked.`
          toast.success(skipped ? `Confirmed ${confirmed}. ${left}` : `Confirmed ${confirmed}`)
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'dmc:confirm-clean')
        // The call itself rejected: some rows may have been confirmed with only the response lost.
        toast.error(actionFailureText(e, 'Confirm failed — check your connection and try again. Some may already be confirmed.'))
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
      } finally {
        busy.current = false
        onClose()
      }
    })
  }

  return (
    <ConfirmActionDialog
      open={!!request?.open}
      onOpenChange={(open) => { if (!open) onClose() }}
      title="Confirm clean entries?"
      description={request && (
        <>
          {total > MAX_CLEAN_CONFIRM
            ? `${request.site}, ${request.when}: ${total} entries are clean. Only the first ${MAX_CLEAN_CONFIRM} by date are confirmed now; confirm again for the rest.`
            : `${request.site}, ${request.when}: ${entriesText(total)} will be confirmed.`}
          {request.others > 0 && ` ${request.others} other unconfirmed ${request.others === 1 ? 'entry stays as it is: it needs' : 'entries stay as they are: they need'} a look, or ${request.others === 1 ? 'is' : 'are'} from today or later.`}
        </>
      )}
      confirmLabel={`Confirm ${sending}`}
      pendingLabel="Confirming…"
      pending={pending}
      onConfirm={run}
    />
  )
}
