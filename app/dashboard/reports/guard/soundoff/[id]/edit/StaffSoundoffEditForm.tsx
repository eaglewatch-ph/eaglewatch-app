'use client'

// The reason form of the Sound-off edit page for STAFF (an SA / supervisor at the row's own site, or a supervisor covering it
// inside the cover window). The guard form (EditGuardSoundoffForm → updateGuardSoundoff) admits only the admin tier and the
// reporter; staff change a row through editGuardSoundoffWithReason, which records WHY (the same reason codes and copy as the DMC
// sound-off card's ✎ Edit). End: hours; Start / End: shift. Type, store and the submission time / photo / GPS stay as captured.
import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { editGuardSoundoffWithReason } from '../../actions'
import { REASON_CODES, REASON_LABELS, type ReasonCode } from '@/lib/dtr-reason'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export const STAFF_EDIT_LIST_PATH = '/dashboard/reports/guard/soundoff'

const TYPE_LABEL: Record<string, string> = { start: 'Start of Duty', end: 'End of Duty', day_off: 'Day-Off' }

export interface StaffAuditEntry {
  id: string
  auditedAt: string
  priorType: string | null
  priorShift: string | null
  priorHours: number | null
  reasonCode: string | null
  reasonDetail: string | null
  editorName: string | null
}

export default function StaffSoundoffEditForm({
  id,
  type,
  initialShift,
  initialHours,
  submittedAt,
  updatedAt,
  guardName,
  detachmentName,
  right,
  auditHistory = [],
}: {
  id: string
  type: string
  initialShift: string
  initialHours: number | null
  submittedAt: string
  updatedAt: string | null
  guardName: string | null
  detachmentName: string | null
  /** Why the viewer may edit: shown as a note for a covering supervisor. */
  right: 'own-site' | 'cover'
  auditHistory?: StaffAuditEntry[]
}) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  // What the form LOADED, kept with the draft below (R1-B8): newer props from a server refresh must not move the stale-form baseline
  // under a draft that still holds the old values. A save that lands (with a warning, the form stays) becomes the new baseline.
  const [loaded, setLoaded] = useState<{ shift: string | null; hours: number | null }>({ shift: initialShift || null, hours: initialHours })
  const [shift, setShift] = useState<'DS' | 'NS'>(initialShift === 'NS' ? 'NS' : 'DS')
  const [hours, setHours] = useState(initialHours != null ? String(initialHours) : '')
  const [reasonCode, setReasonCode] = useState<ReasonCode>('incorrect_soundoff_data')
  const [reasonDetail, setReasonDetail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)

  const isDayOff = type === 'day_off'
  const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`
  // Selects reserve the right edge for the native dropdown arrow (pr-8) so the chosen text is not drawn under it, and ellipsize
  // rather than clip mid-glyph when a long reason label (e.g. "Schedule / assignment change (…)") does not fit a phone.
  const selectCls = `w-full border border-gray-300 rounded-lg pl-3 pr-8 py-2 text-base md:text-sm text-ellipsis focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`

  function save() {
    setError(null)
    setWarning(null)
    if (reasonCode === 'other' && !reasonDetail.trim()) {
      setError('Please describe the reason.')
      return
    }
    const hrsNum = type === 'end' ? parseFloat(hours) : null
    if (type === 'end' && (Number.isNaN(hrsNum!) || hrsNum! < 0 || hrsNum! > 48)) {
      setError('Hours must be between 0 and 48.')
      return
    }
    startTransition(async () => {
      try {
        const res = await editGuardSoundoffWithReason({
          soundoffId: id,
          hoursRendered: hrsNum,
          shift: isDayOff ? null : shift,
          reasonCode,
          reasonDetail: reasonDetail.trim() || null,
          expected: loaded,
        }, STAFF_EDIT_LIST_PATH)
        if (res.error) { setError(res.error); return }
        if (res.warning) {
          // Saved, but the DTR cell will not follow: stay so the SA reads it, and show the saved values.
          setWarning(res.warning)
          setLoaded({ shift: isDayOff ? null : shift, hours: hrsNum })
          await safeRefresh()
          return
        }
        router.push(`${STAFF_EDIT_LIST_PATH}?flash=saved`)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'guard-soundoff:staff-edit')
        // Fixed wording, never the caught text; the edit may have landed, so refresh once.
        toast.error(actionFailureText(e, failedText('Save')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  return (
    <div className="space-y-6">
      {right === 'cover' && (
        <p className="text-sm text-gray-700 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
          You are covering this store on this date, so you can correct its hours and shift here (not delete it).
        </p>
      )}

      <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-800 space-y-1">
        {guardName && <div><span className="font-medium">Guard:</span> {guardName}</div>}
        {detachmentName && <div><span className="font-medium">Store:</span> {detachmentName}</div>}
        <div><span className="font-medium">Type:</span> {TYPE_LABEL[type] ?? type}</div>
        <div><span className="font-medium">Submitted:</span> <PhtDateTime value={submittedAt} preset="weekdayLong" /> (locked)</div>
        {updatedAt && updatedAt !== submittedAt && (
          <div><span className="font-medium">Last edited:</span> <PhtDateTime value={updatedAt} preset="weekdayLong" /></div>
        )}
      </div>

      {type === 'end' && (
        <div>
          <label htmlFor="staff-edit-hours" className="block text-sm font-medium text-gray-700 mb-1">Hours rendered</label>
          <input
            id="staff-edit-hours"
            type="number"
            step="0.25"
            min="0"
            max="48"
            inputMode="decimal"
            value={hours}
            onChange={(e) => setHours(e.target.value)}
            className={inputCls}
          />
        </div>
      )}

      {!isDayOff && (
        <div>
          <label htmlFor="staff-edit-shift" className="block text-sm font-medium text-gray-700 mb-1">Shift</label>
          <select
            id="staff-edit-shift"
            value={shift}
            onChange={(e) => setShift(e.target.value as 'DS' | 'NS')}
            className={`${TAP_SELECT_ALWAYS} ${selectCls}`}
          >
            <option value="DS">Day Shift (DS)</option>
            <option value="NS">Night Shift (NS)</option>
          </select>
        </div>
      )}

      <div>
        <label htmlFor="staff-edit-reason" className="block text-sm font-medium text-gray-700 mb-1">Reason</label>
        <select
          id="staff-edit-reason"
          value={reasonCode}
          title={REASON_LABELS[reasonCode]}
          onChange={(e) => setReasonCode(e.target.value as ReasonCode)}
          className={`${TAP_SELECT_ALWAYS} ${selectCls}`}
        >
          {REASON_CODES.map((code) => (
            <option key={code} value={code}>{REASON_LABELS[code]}</option>
          ))}
        </select>
      </div>

      <div>
        <label htmlFor="staff-edit-detail" className="block text-sm font-medium text-gray-700 mb-1">
          Details {reasonCode === 'other' && <span className="text-red-600">*</span>}
        </label>
        <textarea
          id="staff-edit-detail"
          value={reasonDetail}
          onChange={(e) => setReasonDetail(e.target.value)}
          rows={2}
          placeholder="Optional context for the edit"
          className={inputCls}
        />
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-600 font-medium bg-red-50 border border-red-200 rounded-lg px-4 py-3">
          {error}
        </p>
      )}
      {warning && (
        <p role="status" className="text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
          {warning}
        </p>
      )}

      <div className="flex gap-3 pt-2 border-t border-gray-100">
        <button
          type="button"
          onClick={save}
          disabled={pending}
          className={`px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg disabled:opacity-50 ${TAP_ALWAYS}`}
        >
          {pending ? 'Saving…' : 'Save changes'}
        </button>
        <Link
          href={STAFF_EDIT_LIST_PATH}
          className={`inline-flex items-center px-4 py-2 text-sm text-gray-600 hover:text-gray-900 ${TAP_ALWAYS}`}
        >
          Cancel
        </Link>
      </div>

      {auditHistory.length > 0 && (
        <div className="pt-6 border-t border-gray-200">
          <h3 className="text-sm font-semibold text-gray-900 mb-2">Edit history</h3>
          <p className="text-xs text-gray-500 mb-3">
            Each row is a snapshot of the row state immediately before an edit, newest first.
          </p>
          <ul className="space-y-2">
            {auditHistory.map((a) => (
              <li key={a.id} className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs text-gray-700">
                <div className="flex justify-between gap-2">
                  <span className="font-medium text-gray-900"><PhtDateTime value={a.auditedAt} preset="weekdayLong" /></span>
                  {a.editorName && <span className="text-gray-500">by {a.editorName}</span>}
                </div>
                <div className="mt-1 text-gray-600">
                  Prior: {a.priorType ?? '—'}
                  {a.priorShift ? ` · ${a.priorShift}` : ''}
                  {a.priorHours != null ? ` · ${a.priorHours}hr` : ''}
                </div>
                {(a.reasonCode || a.reasonDetail) && (
                  <div className="mt-1 text-gray-500">
                    {a.reasonCode ?? ''}
                    {a.reasonDetail ? ` — ${a.reasonDetail}` : ''}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
