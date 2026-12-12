'use client'

// "Flag this day" on the admin day page: an open flag (who, when, note, Clear) or the form to raise one. The server actions re-check
// everything; `canFlag` / `canClear` / `hiddenReason` only decide what is shown. The actions do not revalidate the admin pages (hard rule h21),
// so after a write the panel refreshes ONCE (safeRefresh: probe first, never a bare router.refresh()); a row `busy` state (not a transition around write + refresh)
// disables the controls meanwhile, and the refresh itself runs in a transition so they stay disabled until the refreshed page lands.
// A returned refusal that means the panel is behind the data (already flagged / already cleared / no longer pending) also refreshes once, like DayReviewBar;
// other returned errors (rate limit, a failed write) do not.
import { useId, useState, useTransition } from 'react'
import { flagSaPayrollDay, clearSaPayrollDayFlag } from '@/app/dashboard/reports/admin/sa-payroll/[id]/day-flag-actions'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { Textarea } from '@/components/ui/textarea'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isDayFlagStaleRefusal } from '@/lib/sa-payroll/day-flag-copy'
import { DAY_FLAG_NOTE_MAX } from '@/lib/sa-payroll/day-flag-rules'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type OpenDayFlag = { id: string; note: string; flaggedByName: string; flaggedAt: string }
type Props = {
  dmcId: string
  workDate: string
  flag: OpenDayFlag | null
  canFlag: boolean
  canClear: boolean
  hiddenReason: string | null
}

const FLAG_FAILED = 'Flag failed — check your connection and try again.'
const CLEAR_FAILED = 'Clear failed — check your connection and try again.'
const NOT_NOTIFIED = 'Flag saved, but the SA could not be notified. Clear and flag again to resend.'

export default function FlagDayPanel({ dmcId, workDate, flag, canFlag, canClear, hiddenReason }: Props) {
  const safeRefresh = useSafeRefresh()
  const fieldId = useId()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)

  async function submit() {
    setBusy(true); setError(null); setInfo(null)
    try {
      const res = await flagSaPayrollDay(dmcId, workDate, note)
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry is stale (h34).
      const owed = noteServerReached()
      if ('error' in res) {
        setError(res.error)
        if (isDayFlagStaleRefusal(res.error)) { addBreadcrumbLazy('action.rejected', 'sa-payroll:flag-day-stale'); await safeRefresh({ startTransition }) }
        else if (owed) await safeRefresh({ startTransition }) // a returned error revalidated nothing: run the owed recovery refresh
        return
      }
      setNote('')
      if (!res.data.notified) setInfo(NOT_NOTIFIED)
      await safeRefresh({ startTransition })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'sa-payroll:flag-day')
      setError(actionFailureText(e, FLAG_FAILED))
      if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
    } finally {
      setBusy(false)
    }
  }

  async function clear() {
    if (!flag) return
    setBusy(true); setError(null); setInfo(null)
    try {
      const res = await clearSaPayrollDayFlag(flag.id)
      const owed = noteServerReached()
      if ('error' in res) {
        setError(res.error)
        if (isDayFlagStaleRefusal(res.error)) { addBreadcrumbLazy('action.rejected', 'sa-payroll:clear-flag-stale'); await safeRefresh({ startTransition }) }
        else if (owed) await safeRefresh({ startTransition }) // a returned error revalidated nothing: run the owed recovery refresh
        return
      }
      await safeRefresh({ startTransition })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'sa-payroll:clear-flag')
      setError(actionFailureText(e, CLEAR_FAILED))
      if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3" data-testid="day-flag-panel">
      {flag && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-900">
          <p className="text-xs">
            Flagged by {flag.flaggedByName} · <PhtDateTime value={flag.flaggedAt} preset="medium" />
          </p>
          <p className="mt-1 whitespace-pre-wrap">{flag.note}</p>
          {canClear && (
            <button
              type="button"
              onClick={clear}
              disabled={busy || isPending}
              className={cn('mt-2 rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-sm font-medium text-rose-900 hover:bg-rose-100 disabled:opacity-50', TAP_MD)}
            >
              Clear flag
            </button>
          )}
        </div>
      )}
      {!flag && canFlag && (
        <div className="space-y-2">
          <label htmlFor={fieldId} className="block text-sm font-medium text-gray-800">Note for the SA (they get it as a notice)</label>
          <Textarea
            id={fieldId}
            value={note}
            maxLength={DAY_FLAG_NOTE_MAX}
            rows={3}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={submit}
              disabled={busy || isPending || note.trim().length === 0}
              className={cn('rounded-lg bg-rose-700 px-4 py-2 text-sm font-medium text-white hover:bg-rose-800 disabled:opacity-50', TAP_MD)}
            >
              Flag this day
            </button>
            <span className="text-xs text-gray-600">{note.length}/{DAY_FLAG_NOTE_MAX} · a flag does not block Approve</span>
          </div>
        </div>
      )}
      {!flag && !canFlag && <p className="text-sm text-gray-600">{hiddenReason ?? 'No flag on this day.'}</p>}
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      {info && <p role="status" className="text-xs text-amber-800">{info}</p>}
    </div>
  )
}
