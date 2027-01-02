'use client'

// "Hours changed on a date" for one IDOF line (row menu of the store's IDOF list). The line keeps "Hours before" up to the day
// before the date and gets "Hours from that date" from it; nothing is written until Save.
import { useId, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { PhtDate } from '@/components/datetime/PhtDate'
import { formatDatePHT } from '@/lib/datetime/pht'
import { sumDs, sumNs } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { IdofEntry } from '@/types/master-lists'
import { changeIdofHoursFromDate } from './actions'

const HOURS_RANGE = 'Enter hours above 0 and up to 24.'
const validHours = (v: string): boolean => Number(v) > 0 && Number(v) <= 24

export default function IdofHoursFromDateDialog({ detachmentId, entry, onClose }: {
  detachmentId: string
  entry: IdofEntry
  onClose: () => void
}) {
  const id = useId()
  // The line as it was when the window opened, like the inputs: a refresh while it is open changes `entry`, and sending the new
  // values would pass the stale check with the old "Hours before".
  const [line] = useState(() => ({
    id: entry.id, hours: entry.hours_per_day == null ? null : Number(entry.hours_per_day),
    start_date: entry.start_date ?? null, end_date: entry.end_date ?? null,
  }))
  const own = line.hours ?? 12
  const [hoursBefore, setHoursBefore] = useState(String(own))
  const [fromDate, setFromDate] = useState('') // no default: the admin says when the hours changed
  const [hoursAfter, setHoursAfter] = useState(String(own))
  const [tellAccounting, setTellAccounting] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  // On or before the line's start there is no "before": the whole line gets the new hours. No start date = open start.
  const wholeLine = !!fromDate && !!line.start_date && fromDate <= line.start_date
  const changes = Number(hoursAfter) !== own || (!wholeLine && Number(hoursBefore) !== own)
  const rangeOk = validHours(hoursBefore) && validHours(hoursAfter)
  const blocked = !rangeOk ? 'Fix the hours to save.'
    : !changes ? 'Nothing would change yet: enter different hours.'
    : !fromDate ? 'Pick the date the new hours start on to save.'
    : null

  const submit = () => startTransition(async () => {
    setError(null)
    try {
      const res = await changeIdofHoursFromDate({
        detachmentId,
        line,
        fromDate, hoursBefore: Number(hoursBefore), hoursAfter: Number(hoursAfter), tellAccounting,
      })
      // The server answered: a success revalidates the page; a refusal does not, so a refresh owed by an earlier rejected save runs now.
      const refreshOwed = noteServerReached()
      if (res.error) {
        setError(res.error)
        if (refreshOwed) await safeRefresh()
        return
      }
      if (res.unchanged) toast.info('Nothing to change: the line already has these hours.')
      else toast.success(wholeLine ? `Saved: the whole line now has ${Number(hoursAfter)} hours.` : `Saved: ${Number(hoursAfter)} hours from ${formatDatePHT(fromDate)}.`)
      onClose()
      if (res.unchanged && refreshOwed) await safeRefresh()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'detachments:idof-hours-from-date')
      // A toast, not inline: if the save landed, the refresh can move this line to "Ended lines" and take the dialog with it.
      toast.error(actionFailureText(e, maybeDoneText('Save', 'saved')))
      if (!isSignedOutRejection(e)) await safeRefresh()
    }
  })

  const hoursField = (name: string, label: string, value: string, set: (v: string) => void) => (
    <div>
      <label htmlFor={`${id}-${name}`} className="mb-1 block text-sm font-medium">{label}</label>
      <Input
        id={`${id}-${name}`} type="number" inputMode="decimal" min="0.25" max="24" step="0.25" value={value}
        onChange={(e) => { set(e.target.value); setError(null) }}
        aria-invalid={!validHours(value)} aria-describedby={validHours(value) ? undefined : `${id}-${name}-error`}
        className={TAP_MD}
      />
      {!validHours(value) && <p id={`${id}-${name}-error`} className="mt-1 text-xs text-danger-fg">{HOURS_RANGE}</p>}
    </div>
  )

  return (
    // Escape, the ✕ and an outside click all come through here: none closes it while saving.
    <Dialog open onOpenChange={(open) => { if (!open && !isPending) onClose() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Hours changed on a date</DialogTitle>
          <DialogDescription>
            {entry.post_assignment}{entry.idof_number ? ` · IDOF #${entry.idof_number}` : ''}. Before the date the line shows the old hours; from the date, the new ones.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {hoursField('before', 'Hours before', hoursBefore, setHoursBefore)}
          <div>
            <label htmlFor={`${id}-from`} className="mb-1 block text-sm font-medium">New hours start on</label>
            <Input
              id={`${id}-from`} type="date" required value={fromDate}
              onChange={(e) => { setFromDate(e.target.value); setError(null) }}
              aria-describedby={wholeLine ? `${id}-whole` : undefined} className={TAP_MD}
            />
            {wholeLine && (
              <p id={`${id}-whole`} className="mt-1 text-xs text-muted-foreground">
                This line starts on <PhtDate ymd={line.start_date ?? ''} />, so all of it gets the hours from that date.
              </p>
            )}
          </div>
          {hoursField('after', 'Hours from that date', hoursAfter, setHoursAfter)}
          {sumDs(entry) > 0 && sumNs(entry) > 0 && (
            <p className="text-xs text-muted-foreground">This line covers day and night, so both shifts change.</p>
          )}
          <label htmlFor={`${id}-tell`} className={cn(TAP_MD, 'flex cursor-pointer items-center gap-2 text-sm')}>
            {/* tap-ok: the wrapping label carries TAP_MD, it is the 44px row */}
            <Checkbox id={`${id}-tell`} checked={tellAccounting} onCheckedChange={(v) => setTellAccounting(v === true)} />
            Tell Accounting
          </label>
          {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
          {blocked && <p id={`${id}-blocked`} className="text-xs text-muted-foreground">{blocked}</p>}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={isPending} onClick={onClose} className={TAP_MD}>
            Cancel
          </Button>
          <Button type="button" disabled={isPending || blocked !== null} onClick={submit} aria-describedby={blocked ? `${id}-blocked` : undefined} className={cn(TAP_MD)}>
            {isPending ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
