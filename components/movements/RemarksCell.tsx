'use client'

// components/movements/RemarksCell.tsx
//
// Inline reviewer-remarks editor for a Guard Movement row. Autosaves on blur
// via the updateReviewerNotes server action. Extracted from
// GuardMovementSection so shared movement tables (Records, Tracker, Borrowed,
// queue config) can import it without pulling in the whole legacy section.
//
// A refused save stays unsaved and shows the action's fixed text under the box (it used to read as saved); a lost response (`uncertain`) or a
// rejected action may have committed, so each repaints once through the safe refresh (house rule h34). A success needs none: the action
// revalidates the page.

import { useEffect, useRef, useState, useTransition } from 'react'
import { updateReviewerNotes } from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'

const REJECTED_TEXT = maybeDoneText('Remarks', 'saved')

/** `fitColumn` (opt-in, default off): drop the 160 px minimum so the cell fits a narrow fixed table column (Out Guards,
 *  New Guards, Records). */
export function RemarksCell({ rowId, initial, fitColumn = false, onUnmountedFailure, onSaved }: { rowId: string; initial: string | null; fitColumn?: boolean; onUnmountedFailure?: (msg: string) => void; onSaved?: () => void }) {
  const [value, setValue] = useState(initial ?? '')
  const [saved, setSaved] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  // A save can fail after its box is gone (the phone card closes Details on the same tap that blurs it): the message then goes to the owner's line.
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  function fail(msg: string) {
    setError(msg)
    if (!mounted.current) onUnmountedFailure?.(msg)
  }

  function save() {
    startTransition(async () => {
      try {
        const res = await updateReviewerNotes(rowId, value)
        // The server answered. An ok revalidated the page; a returned error wrote nothing, so only a refresh an earlier rejected save owed runs.
        const owed = noteServerReached()
        if (res.ok) {
          setError(null)
          setSaved(true)
          onSaved?.()
          return
        }
        fail(res.error ?? 'Could not save the remarks — nothing was changed. Try again.')
        // An uncertain result (a lost response) may have committed: repaint once like a rejection. Awaited so the box stays locked until decided.
        if (owed || res.uncertain) await safeRefresh()
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'movements:remarks')
        // Rejected (network drop / deploy / crash): the write may have landed — fixed text, stay unsaved, repaint once.
        fail(actionFailureText(e, REJECTED_TEXT))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  return (
    <div className={fitColumn ? 'min-w-0' : 'min-w-[160px]'}>
      <textarea
        rows={2}
        value={value}
        disabled={pending}
        onChange={(e) => { setValue(e.target.value); setSaved(false) }}
        onBlur={() => { if (!saved) save() }}
        className={`w-full text-base md:text-xs rounded border-gray-200 focus:border-blue-400 focus:ring-1 focus:ring-blue-400 resize-none disabled:bg-gray-50 disabled:text-gray-400 ${TAP_MD}`}
        placeholder="Add remarks…"
      />
      {error && <p role="alert" className="mt-0.5 text-[10px] text-red-600">{error}</p>}
      {!saved && (
        <button onClick={save} disabled={pending} className={`mt-0.5 text-[10px] text-blue-600 hover:underline disabled:opacity-50 ${TAP_MD}`}>
          {pending ? 'Saving…' : 'Save'}
        </button>
      )}
    </div>
  )
}
