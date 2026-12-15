'use client'

import { useActionState, useState } from 'react'
import Link from 'next/link'
import { updateGuardSoundoff } from '../../actions'
import DetachmentPicker from '@/components/reports/DetachmentPicker'
import {
  formatShiftWindow,
  isUnpostedShift,
  soleConfiguredShift,
  type ShiftKey,
} from '@/lib/soundoff/configured-shifts'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { MIN_SOUNDOFF_HOURS, MAX_SOUNDOFF_HOURS, MAX_CORRECTION_HOURS } from '@/lib/soundoff/hours-range'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { PhtTime } from '@/components/datetime/PhtTime'
import { classifyDivergence, prescribedForPick } from '@/lib/soundoff/prescribed'
import EndReportFields from '@/components/reports/EndReportFields'
import { REASON_CODES, REASON_LABELS, type ReasonCode } from '@/lib/dtr-reason'

const TYPES = [
  { value: 'start',   label: 'Start of Duty' },
  { value: 'end',     label: 'End of Duty' },
  { value: 'day_off', label: 'Day-Off' },
]

interface AuditEntry {
  id: string
  auditedAt: string
  priorType: string | null
  priorShift: string | null
  priorHours: number | null
  reasonCode: string | null
  reasonDetail: string | null
  editorName: string | null
}

interface Props {
  id: string
  initialType: string
  initialShift: string
  initialHours: number | null
  initialDetachmentId: string
  submittedAt: string
  updatedAt: string | null
  guardName: string | null
  detachments: {
    id: string
    name: string
    duty_ds_start?: string | null
    duty_ds_end?: string | null
    duty_ns_start?: string | null
    duty_ns_end?: string | null
    /** #3342: the store's prescribed hours (only shipped while the own edit window is open: the extension / undertime question). */
    prescribed_ds?: number | null
    prescribed_ns?: number | null
  }[]
  auditHistory?: AuditEntry[]
  /** Admins can change any field including type. Guards (default) can only
   *  edit details within their original type — flipping day_off→start makes
   *  the row appear as "started shift days ago, never ended" which breaks
   *  today's open-session check. */
  canEditType?: boolean
  /** View only: every control is disabled and there is no Save button. For a
   *  viewer who may open the record (e.g. a supervisor following the DMC card's
   *  "View" link) but may not save it — updateGuardSoundoff admits only the
   *  admin tier and the submitter. The edit history stays visible. */
  readOnly?: boolean
  /** #3342: ISO instant the guard's own 30-minute edit window closes (an own End inside the window only). */
  windowEndsAt?: string | null
  /** #3342: why this End can no longer be changed here (fixed sentence from the page); shown with the view-only note. */
  lockNote?: string | null
}

/**
 * Visual radio dot for a `sr-only` radio — the label (`px-4 py-3` = 44px) is
 * the real tap target, same idea as the `CheckRow` checkbox pattern in
 * SAInspectionSPForm.tsx. Purely CSS (`peer-checked:`), no extra state.
 */
function RadioDot() {
  return (
    <span className="flex-shrink-0 w-5 h-5 rounded-full border-2 border-gray-300 bg-white transition-colors peer-checked:bg-blue-600 peer-checked:border-blue-600 peer-checked:ring-4 peer-checked:ring-inset peer-checked:ring-white" />
  )
}

export default function EditGuardSoundoffForm({
  id,
  initialType,
  initialShift,
  initialHours,
  initialDetachmentId,
  submittedAt,
  updatedAt,
  guardName,
  detachments,
  auditHistory = [],
  canEditType = false,
  readOnly = false,
  windowEndsAt = null,
  lockNote = null,
}: Props) {
  const [state, formAction, isPending] = useActionState(updateGuardSoundoff, {})
  // The values the form LOADED, captured together with the draft below (R1-B8): a server refresh that hands this still-mounted form
  // newer props must not move the stale-form baseline under a draft that still holds the old values.
  const [loaded] = useState({ type: initialType, shift: initialShift, hours: initialHours, detachmentId: initialDetachmentId })
  const [type, setType] = useState(initialType)
  const [shift, setShift] = useState(initialShift)
  const [hours, setHours] = useState(initialHours != null ? String(initialHours) : '')
  // one draft per report kind, like the filing form: an extension explanation must not arrive pre-filled in an undertime question (or the reverse)
  const [extensionReason, setExtensionReason] = useState('')
  const [undertimeReason, setUndertimeReason] = useState('')
  const [correctionCode, setCorrectionCode] = useState<ReasonCode>('incorrect_soundoff_data')
  const [correctionDetail, setCorrectionDetail] = useState('')
  // Tracked so the shift radios can show the picked store's duty windows and
  // warn when the shift being saved isn't one the store posts. Unlike the new-
  // sound-off form this never auto-selects: an edit already has a shift, and
  // silently rewriting it would defeat the point of an audited correction.
  const [detachmentId, setDetachmentId] = useState(initialDetachmentId)
  const selectedDetachment = detachmentId
    ? detachments.find((d) => d.id === detachmentId)
    : undefined
  const soleShift = soleConfiguredShift(selectedDetachment)
  const shiftIsUnposted = isUnpostedShift(selectedDetachment, shift as ShiftKey | '')

  const isDayOff = type === 'day_off'
  // #3342: inside the own window, hours / shift / store that differ from what loaded ask the same extension / undertime question as at filing (the server re-judges and files the report)
  const hoursNum = hours.trim() === '' ? NaN : Number(hours)
  const changedEnd = type === 'end' && windowEndsAt !== null
    && (shift !== loaded.shift || detachmentId !== loaded.detachmentId || hoursNum !== (loaded.hours ?? NaN))
  const divergence = changedEnd ? classifyDivergence(hoursNum, prescribedForPick(selectedDetachment, shift as ShiftKey | '')) : 'none'
  // Admin mode: a type / hours / shift / store change of a row that is or becomes an End is a correction that records why (the same reason codes as the DMC card's Edit)
  const endCorrection = canEditType && !readOnly && (type === 'end' || loaded.type === 'end')
    && (type !== loaded.type || shift !== loaded.shift || detachmentId !== loaded.detachmentId
      || (type === 'end' && !(hoursNum === (loaded.hours ?? NaN))))
  // Page has no layout switch (single-column edit form) → TAP_ALWAYS.
  const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`

  return (
    <form action={formAction} className="space-y-6">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="expected_shift" value={loaded.shift} />
      <input type="hidden" name="expected_hours" value={loaded.hours ?? ''} />
      <input type="hidden" name="expected_detachment_id" value={loaded.detachmentId ?? ''} />
      <input type="hidden" name="expected_type" value={loaded.type} />

      {readOnly && (
        <p className="text-sm text-gray-700 bg-gray-50 border border-gray-200 rounded-lg px-4 py-3">
          {lockNote ?? "View only. Corrections to this sound-off are made from the DMC sound-off card's ✎ Edit by someone with edit access for this store, which records a reason."}
        </p>
      )}
      {!readOnly && windowEndsAt && (
        <p className="text-sm text-blue-800 bg-blue-50 border border-blue-200 rounded-lg px-4 py-3">
          You can change this until <PhtTime value={windowEndsAt} />.
        </p>
      )}

      <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-800 space-y-1">
        {guardName && <div><span className="font-medium">Guard:</span> {guardName}</div>}
        <div><span className="font-medium">Submitted:</span> <PhtDateTime value={submittedAt} preset="weekdayLong" /> (locked)</div>
        {updatedAt && updatedAt !== submittedAt && (
          <div><span className="font-medium">Last edited:</span> <PhtDateTime value={updatedAt} preset="weekdayLong" /></div>
        )}
      </div>

      {/* A disabled fieldset disables every native control inside it — the one
          switch for view-only mode (same shape as UnlinkedSlotsSection). */}
      <fieldset disabled={readOnly} className="contents">
      {/* Type */}
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">
          Type <span className="text-red-500">*</span>
        </label>
        {canEditType ? (
          <div className="flex flex-col gap-2">
            {TYPES.map((opt) => (
              <label key={opt.value}
                className="flex items-center gap-3 border border-gray-300 rounded-lg px-4 py-3 cursor-pointer hover:bg-blue-50 has-[:checked]:border-blue-600 has-[:checked]:bg-blue-50">
                <input
                  type="radio"
                  name="type"
                  value={opt.value}
                  required
                  checked={type === opt.value}
                  onChange={() => setType(opt.value)}
                  className="peer sr-only"
                />
                <RadioDot />
                <span className="text-sm font-medium text-gray-700">{opt.label}</span>
              </label>
            ))}
          </div>
        ) : (
          <>
            <input type="hidden" name="type" value={type} />
            <div className="border border-gray-200 rounded-lg px-4 py-2.5 text-sm font-medium text-gray-700 bg-gray-50">
              {TYPES.find((t) => t.value === type)?.label ?? type}
            </div>
            {!readOnly && (
              <p className="text-xs text-gray-500 mt-1.5">
                Type is locked. To change between Day-Off and Start/End of Duty,
                delete this entry from your sound-off list and file a new one.
              </p>
            )}
          </>
        )}
      </div>

      {/* Shift — hidden for Day-Off */}
      {!isDayOff && (
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Shift <span className="text-red-500">*</span>
          </label>
          <div className="grid grid-cols-2 gap-3">
            {([
              { value: 'DS', label: 'Day Shift (DS)' },
              { value: 'NS', label: 'Night Shift (NS)' },
            ] as { value: ShiftKey; label: string }[]).map((opt) => {
              const dutyWindow = formatShiftWindow(selectedDetachment, opt.value)
              return (
                <label key={opt.value}
                  className="flex items-center gap-2 border border-gray-300 rounded-lg px-4 py-3 cursor-pointer hover:bg-blue-50 has-[:checked]:border-blue-600 has-[:checked]:bg-blue-50">
                  <input
                    type="radio"
                    name="shift"
                    value={opt.value}
                    required={!isDayOff}
                    checked={shift === opt.value}
                    onChange={() => setShift(opt.value)}
                    className="peer sr-only"
                  />
                  <RadioDot />
                  <span className="text-sm font-medium text-gray-700">
                    {opt.label}
                    {dutyWindow && (
                      <span className="block text-xs font-normal text-gray-500">{dutyWindow}</span>
                    )}
                  </span>
                </label>
              )
            })}
          </div>
          {shiftIsUnposted && (
            <p className="mt-2 flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <span aria-hidden>💡</span>
              <span>
                This store has no{' '}
                <span className="font-semibold">{shift === 'DS' ? 'day' : 'night'} shift</span> post
                {soleShift && (
                  <>
                    {' '}— its only duty runs{' '}
                    <span className="font-semibold">{formatShiftWindow(selectedDetachment, soleShift)}</span>
                    {' '}({soleShift === 'DS' ? 'Day Shift' : 'Night Shift'})
                  </>
                )}
                . Double-check this is really the shift that was worked.
              </span>
            </p>
          )}
        </div>
      )}

      {/* Detachment — shown for all types (Day-Off can now carry the active
          detachment the guard actually covers). */}
      <div>
        <DetachmentPicker
          name="detachment_id"
          detachments={detachments}
          defaultId={initialDetachmentId}
          label="Detachment"
          onChange={setDetachmentId}
        />
      </div>

      {/* Hours — only End-of-Duty */}
      {type === 'end' && (
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Hours rendered</label>
          <input
            type="number"
            name="hours_rendered"
            value={hours}
            onChange={(e) => setHours(e.target.value)}
            step="0.25"
            min={canEditType ? 0 : MIN_SOUNDOFF_HOURS}
            max={canEditType ? MAX_CORRECTION_HOURS : MAX_SOUNDOFF_HOURS}
            inputMode="decimal"
            className={inputCls}
          />
        </div>
      )}
      <EndReportFields
        kind={divergence}
        prescribedHours={prescribedForPick(selectedDetachment, shift as ShiftKey | '')}
        reason={divergence === 'extension' ? extensionReason : undertimeReason}
        onReasonChange={divergence === 'extension' ? setExtensionReason : setUndertimeReason}
      />
      {endCorrection && (
        <div className="rounded-lg border bg-muted px-4 py-3 space-y-3">
          <p className="text-sm font-medium text-foreground">This changes an End of Duty: say why.</p>
          <div>
            <label htmlFor="edit-reason-code" className="block text-sm font-medium text-foreground mb-1">Reason</label>
            <select
              id="edit-reason-code"
              name="edit_reason_code"
              required
              value={correctionCode}
              title={REASON_LABELS[correctionCode]}
              onChange={(e) => setCorrectionCode(e.target.value as ReasonCode)}
              className={`w-full border rounded-lg pl-3 pr-8 py-2 text-base md:text-sm text-ellipsis focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_SELECT_ALWAYS}`}
            >
              {REASON_CODES.map((code) => (
                <option key={code} value={code}>{REASON_LABELS[code]}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="edit-reason-detail" className="block text-sm font-medium text-foreground mb-1">
              Details {correctionCode === 'other' && <span className="text-red-600">*</span>}
            </label>
            <textarea
              id="edit-reason-detail"
              name="edit_reason_detail"
              required={correctionCode === 'other'}
              value={correctionDetail}
              onChange={(e) => setCorrectionDetail(e.target.value)}
              rows={2}
              placeholder="Optional context for the edit"
              className={inputCls}
            />
          </div>
        </div>
      )}
      </fieldset>

      {state?.error && (
        <p className="text-sm text-red-600 font-medium bg-red-50 border border-red-200 rounded-lg px-4 py-3">
          {state.error}
        </p>
      )}

      <div className="flex gap-3 pt-2 border-t border-gray-100">
        {!readOnly && (
          <button
            type="submit"
            disabled={isPending}
            className={`px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg disabled:opacity-50 ${TAP_ALWAYS}`}
          >
            {isPending ? 'Saving…' : 'Save changes'}
          </button>
        )}
        <Link
          href="/dashboard/reports/guard/soundoff"
          className={`inline-flex items-center px-4 py-2 text-sm text-gray-600 hover:text-gray-900 ${TAP_ALWAYS}`}
        >
          {readOnly ? 'Back' : 'Cancel'}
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
                  Prior:{' '}
                  {a.priorType ?? '—'}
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
    </form>
  )
}
