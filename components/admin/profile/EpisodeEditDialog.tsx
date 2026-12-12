// components/admin/profile/EpisodeEditDialog.tsx
'use client'

import { useState, useTransition } from 'react'
import { Pencil } from 'lucide-react'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { editEpisodeDates } from '@/app/dashboard/admin/human-resources/employees/[id]/episode-actions'
import { datePriorStint } from '@/app/dashboard/admin/human-resources/experience/backfill/actions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

/** Which fields the dialog offers, derived from the row's shape (spec §2). */
type Kind = 'marker' | 'open' | 'closed'

export function EpisodeEditDialog({
  episodeId, startDate, endDate, exitReason, source, otherRanges,
}: {
  episodeId: string
  startDate: string | null
  endDate: string | null
  exitReason: string | null
  source: string
  /** The guard's OTHER dated episodes — for the non-blocking overlap warning
   *  (overlaps are tolerated — the tenure view interval-merges — but the
   *  editor should say so before saving). */
  otherRanges: { start: string; end: string | null }[]
}) {
  const kind: Kind =
    source === 'legacy_array' && startDate === null ? 'marker'
    : exitReason === null ? 'open'
    : 'closed'

  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [start, setStart] = useState(startDate ?? '')
  const [end, setEnd] = useState(endDate ?? '')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  // Non-blocking: overlaps are merged by the tenure math, but the editor
  // should say so rather than let a typo silently vanish into a merge.
  const overlapWarning = (() => {
    if (!start) return null
    const effEnd = kind === 'open' ? '9999-12-31' : (end || null)
    if (!effEnd) return null
    const hit = otherRanges.some(r => start <= (r.end ?? '9999-12-31') && r.start <= effEnd)
    return hit ? 'These dates overlap another episode on this timeline — overlapping days are merged, not double-counted. Double-check the 201 file.' : null
  })()

  const save = () => {
    setError(null)
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof datePriorStint>>
      try {
        res = kind === 'marker'
          ? await datePriorStint(episodeId, { start, end })
          : await editEpisodeDates(episodeId, {
              ...(start && start !== (startDate ?? '') ? { start } : {}),
              ...(kind === 'closed' && end && end !== (endDate ?? '') ? { end } : {}),
            })
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress
        addBreadcrumbLazy('action.rejected', 'episode-edit:dates')
        // The call itself rejected (network drop, deploy, server crash). It is a single
        // update that may have landed with only the response lost, so repaint once, through useSafeRefresh
        // and awaited inside the transition so Save stays locked until the probe is decided. The dialog stays
        // open with the typed dates, hence the "your changes are still here" wording when the server is down.
        setError(actionFailureText(e, 'Save failed — check your connection and try again.'))
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      // The server answered. Neither editor action revalidates, so an owed refresh from an earlier rejected
      // save (toast up / online retry armed) is run here after a returned error; an ok is followed by the refresh below.
      const refreshOwed = noteServerReached()
      if ('error' in res && res.error) {
        setError(res.error)
        if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      // Refresh first (awaited inside the transition, so Save stays locked until the refreshed episode lands), then close.
      await safeRefresh({ startTransition })
      setOpen(false)
    })
  }

  return (
    <Dialog open={open} onOpenChange={o => { setOpen(o); setError(null) }}>
      <DialogTrigger asChild>
        <button
          type="button"
          className={cn('ml-2 inline-flex items-center text-gray-400 hover:text-indigo-600', TAP_ICON_MD)}
          aria-label="Edit episode dates"
        >
          <Pencil className="h-3.5 w-3.5" aria-hidden />
        </button>
      </DialogTrigger>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {kind === 'marker' ? 'Date this prior stint' : 'Correct episode dates'}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {kind === 'marker' && (
            <p className="text-xs text-gray-500">
              Enter the stint&apos;s dates from the 201 file. Once saved, these years count toward tenure.
            </p>
          )}
          <label className="block">
            <span className="text-xs text-gray-600">Start date</span>
            <input type="date" value={start} onChange={e => setStart(e.target.value)}
              className={cn('mt-1 w-full rounded border border-gray-200 px-2 py-1.5', TAP_MD)} />
          </label>
          {kind !== 'open' && (
            <label className="block">
              <span className="text-xs text-gray-600">End date</span>
              <input type="date" value={end} onChange={e => setEnd(e.target.value)}
                className={cn('mt-1 w-full rounded border border-gray-200 px-2 py-1.5', TAP_MD)} />
            </label>
          )}
          {kind === 'open' && (
            <p className="text-xs text-gray-500">
              Open stint — only the start date can be corrected here. Closing a stint is done by filing a movement.
            </p>
          )}
          {overlapWarning && <p className="text-xs text-amber-600">{overlapWarning}</p>}
          {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={pending} className={TAP_MD}>Cancel</Button>
          <Button onClick={save} disabled={pending || !start || (kind === 'marker' && !end)} className={TAP_MD}>
            {pending ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
