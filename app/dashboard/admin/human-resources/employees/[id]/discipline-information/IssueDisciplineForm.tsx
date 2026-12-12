'use client'

import { useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { issueDisciplineRecord } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

type Outcome =
  | 'verbal_warning'
  | 'written_warning'
  | 'suspension'
  | 'demotion'
  | 'termination'
  | 'dismissed_no_action'

const OUTCOMES: ReadonlyArray<readonly [Outcome, string]> = [
  ['verbal_warning',      'Verbal warning'],
  ['written_warning',     'Written warning'],
  ['suspension',          'Suspension'],
  ['demotion',            'Demotion'],
  ['termination',         'Termination'],
  ['dismissed_no_action', 'Dismissed — no action'],
] as const

type Props = { employeeId: string; promptedByDeviationActionId?: string }

export default function IssueDisciplineForm({ employeeId, promptedByDeviationActionId }: Props) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [outcome, setOutcome] = useState<Outcome>('verbal_warning')
  const [resolutionDate, setResolutionDate] = useState('')
  const [notes, setNotes] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement | null>(null)

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setErr(null)
    const fd = new FormData(e.currentTarget)
    // FormData omits these defaults; inject so the action sees them.
    fd.set('employee_id', employeeId)
    if (promptedByDeviationActionId) fd.set('prompted_by_deviation_action', promptedByDeviationActionId)
    startTransition(async () => {
      let r: Awaited<ReturnType<typeof issueDisciplineRecord>>
      try {
        r = await issueDisciplineRecord(fd)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'discipline:issue')
        // The record may have committed with only the response lost: fixed text, the form keeps what was typed so it stays retryable, and one probed
        // recovery refresh (inside the transition, so the form stays locked until the list shows the record, if it landed) so the user can see before retrying.
        setErr(actionFailureText(e, maybeDoneText('Issue', 'issued')))
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
        return
      }
      // The server answered: drop a stale connection toast. A returned error revalidated nothing, so run the recovery refresh an earlier rejected issue
      // may owe (it may have committed); an ok result runs its own refresh below.
      const refreshOwed = noteServerReached()
      if (!r.ok) { setErr(r.error); if (refreshOwed) await safeRefresh({ startTransition }); return }
      toast.success('Discipline record issued.')
      setOutcome('verbal_warning')
      setResolutionDate('')
      setNotes('')
      formRef.current?.reset()
      // Inside the transition that locks the form: it stays locked until the refreshed list lands, so a second issue cannot go out against the stale list.
      await safeRefresh({ startTransition })
    })
  }

  return (
    <form ref={formRef} onSubmit={submit} className="rounded-lg border border-gray-200 bg-white p-4 space-y-2 text-sm">
      <h3 className="font-semibold text-gray-900">Issue discipline</h3>
      <label className="block">
        <span className="text-xs font-medium text-gray-700">Outcome</span>
        <select
          name="outcome"
          value={outcome}
          onChange={(e) => setOutcome(e.currentTarget.value as Outcome)}
          className={cn('mt-1 block w-full rounded border-gray-300 text-base md:text-sm py-1.5 px-2', TAP_SELECT_MD)}
        >
          {OUTCOMES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </label>
      <label className="block">
        <span className="text-xs font-medium text-gray-700">Resolution date (optional)</span>
        <input
          type="date"
          name="resolution_date"
          value={resolutionDate}
          onChange={(e) => setResolutionDate(e.currentTarget.value)}
          className={cn('mt-1 block w-full rounded border-gray-300 text-base md:text-sm py-1.5 px-2', TAP_MD)}
        />
      </label>
      <label className="block">
        <span className="text-xs font-medium text-gray-700">Evidence file (optional, max 5 MB — PDF, JPG, PNG, WEBP)</span>
        <input
          type="file"
          name="evidence_file"
          accept="application/pdf,image/jpeg,image/png,image/webp"
          className={cn('mt-1 block w-full text-sm py-1.5', TAP_MD)}
        />
        <span className="text-xs text-gray-500 mt-1 block">
          Uploads to private HR storage. Only admins, supervisors, and accounting can view.
        </span>
      </label>
      <label className="block">
        <span className="text-xs font-medium text-gray-700">Notes</span>
        <textarea
          name="notes"
          value={notes}
          onChange={(e) => setNotes(e.currentTarget.value)}
          rows={3}
          className={cn('mt-1 block w-full rounded border-gray-300 text-base md:text-sm py-1.5 px-2', TAP_MD)}
        />
      </label>
      {err && <p className="text-xs text-red-600">{err}</p>}
      <div className="flex justify-end">
        <button
          type="submit"
          disabled={pending}
          className={cn(`px-3 py-1.5 rounded text-sm text-white ${pending ? 'bg-gray-300' : 'bg-gray-900 hover:bg-gray-800'}`, TAP_MD)}
        >
          {pending ? 'Saving…' : 'Issue'}
        </button>
      </div>
    </form>
  )
}
