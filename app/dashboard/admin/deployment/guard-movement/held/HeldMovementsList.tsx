'use client'

// The super-admin list of UNCLEARED held movements (#212). Each row is a stacked card (it wraps on a phone and on a desktop alike) with the
// movement's facts, a link to its page and a Clear button. Clear opens a ConfirmActionDialog that needs a non-blank note, then calls
// clearHeldMovement. A success is repainted by the action's own revalidate (no refresh here); a rejected call, or a returned 'uncertain' failure (the clear
// may have landed, or the movement changed under the page), gets the fixed text, one safe refresh (h34) and closes the dialog. A definite returned refusal keeps the dialog open with the note, so a retry needs no retyping.
import { useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Panel } from '@/components/ui/panel'
import { Textarea } from '@/components/ui/textarea'
import { PhtDate } from '@/components/datetime/PhtDate'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_MD } from '@/lib/ui/tap-target'
import { HELD_ALREADY_CLEARED_MESSAGE, HELD_CLEARED_MESSAGE, HELD_CLEAR_REJECTED_MESSAGE, heldReasonText, normalizeHeldNote } from '@/lib/movements/held-movements'
import { clearHeldMovement } from './actions'

export type HeldRow = {
  movementId: string
  typeLabel: string
  guardName: string
  storeName: string
  /** YYYY-MM-DD, or '' when the movement row could not be read. */
  effectiveDate: string
  /** The movement's row version (rev) as read with the page (null when the movement row could not be read): the clear is refused if the movement has changed since. */
  rev: number | null
  /** ISO instant the hold was listed. */
  listedAt: string
  reason: string
}

export default function HeldMovementsList({ rows }: { rows: HeldRow[] }) {
  const [target, setTarget] = useState<HeldRow | null>(null)
  const [note, setNote] = useState('')
  const [pending, start] = useTransition()
  const safeRefresh = useSafeRefresh()

  function close() {
    setTarget(null)
    setNote('')
  }

  function runClear() {
    if (!target || !normalizeHeldNote(note)) return
    const row = target
    start(async () => {
      let res: Awaited<ReturnType<typeof clearHeldMovement>>
      try {
        res = await clearHeldMovement(row.movementId, note, row.rev)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'held-movement:clear')
        // The call rejected (network drop, deploy, a refused session): the clear may have landed, so repaint once.
        close()
        toast.error(actionFailureText(e, HELD_CLEAR_REJECTED_MESSAGE))
        if (!isSignedOutRejection(e)) await safeRefresh()
        return
      }
      const owed = noteServerReached()
      if ('error' in res) {
        toast.error(res.error)
        if (res.uncertain) {
          // The reply proves nothing: the clear may have landed, so the list is re-read and the dialog closes.
          close()
          await safeRefresh()
          return
        }
        // A definite refusal changed nothing: the dialog and the note stay for a retry.
        if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
        return
      }
      close()
      toast.success(res.data.status === 'cleared' ? HELD_CLEARED_MESSAGE : HELD_ALREADY_CLEARED_MESSAGE)
    })
  }

  if (rows.length === 0) {
    return (
      <Panel>
        <EmptyState kind="nothing-yet" message="No movements are held for a check. Nothing needs clearing." />
      </Panel>
    )
  }

  return (
    <>
      <ul className="space-y-3" aria-label="Held movements">
        {rows.map((row) => (
          <li key={row.movementId} className="rounded-lg border bg-card p-4">
            <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
              <div className="min-w-0 space-y-1">
                <p className="break-words font-medium text-foreground">
                  {row.typeLabel} — {row.guardName}
                </p>
                <p className="break-words text-sm text-muted-foreground">
                  {row.storeName} · effective {row.effectiveDate ? <PhtDate ymd={row.effectiveDate} /> : 'date unknown'} · held since <PhtDate instant={row.listedAt} />
                </p>
                <p className="break-words text-sm text-muted-foreground">Why: {heldReasonText(row.reason)}</p>
                <Link
                  href={`/dashboard/admin/deployment/guard-movement/${row.movementId}`}
                  className={`inline-flex items-center text-sm text-link underline-offset-2 hover:underline ${TAP_MD}`}
                >
                  Open the movement
                </Link>
              </div>
              <Button type="button" variant="outline" className={`${TAP_MD} w-full md:w-auto`} disabled={pending} onClick={() => setTarget(row)}>
                Clear hold
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <ConfirmActionDialog
        open={target !== null}
        onOpenChange={(open) => { if (!open) close() }}
        title="Clear this hold?"
        description={
          target
            ? `${target.typeLabel} for ${target.guardName}. Once cleared, it can be undone or deleted again. Write a note saying why it is safe to release; it is kept with the record.`
            : ''
        }
        confirmLabel="Clear hold"
        pendingLabel="Clearing…"
        pending={pending}
        confirmDisabled={!normalizeHeldNote(note)}
        onConfirm={runClear}
      >
        <label htmlFor="held-clear-note" className="mt-3 block text-sm font-medium text-foreground">
          Note (required)
        </label>
        <Textarea id="held-clear-note" value={note} onChange={(e) => setNote(e.target.value)} className="mt-1" rows={3} />
      </ConfirmActionDialog>
    </>
  )
}
