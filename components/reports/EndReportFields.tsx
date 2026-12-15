'use client'

import { Textarea } from '@/components/ui/textarea'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

/**
 * Visual radio dot for a `sr-only` radio — the label (already `px-4 py-3` =
 * 44px, or `TAP_ALWAYS` where it isn't padded) is the real tap target, same
 * idea as the `CheckRow` checkbox pattern in SAInspectionSPForm.tsx. Purely
 * CSS (`peer-checked:`), so it works for both the controlled Type/Shift
 * radios and the uncontrolled relief-arrived radios without extra state.
 */
export function RadioDot({ color }: { color: 'blue' | 'amber' | 'sky' }) {
  const checkedCls = {
    // ewds-ok: a selected-radio dot, moved verbatim from NewGuardSoundoffForm (not a main action button)
    blue: 'peer-checked:bg-blue-600 peer-checked:border-blue-600',
    amber: 'peer-checked:bg-amber-600 peer-checked:border-amber-600',
    sky: 'peer-checked:bg-sky-600 peer-checked:border-sky-600',
  }[color]
  // ewds-ok: moved verbatim from NewGuardSoundoffForm so the filing form's radios render exactly as before (the drift was already counted there)
  const dotCls = `flex-shrink-0 w-5 h-5 rounded-full border-2 border-gray-300 bg-white transition-colors peer-checked:ring-4 peer-checked:ring-inset peer-checked:ring-white ${checkedCls}`
  return <span className={dotCls} />
}

const YES_NO = [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }]

interface Props {
  /** Which report the hours need; 'none' renders nothing. */
  kind: 'extension' | 'undertime' | 'none'
  /** The store's prescribed hours for the picked shift (shown in the heading and posted as `prescribed_hours`). */
  prescribedHours: number | null
  /** Controlled reason text for the shown kind. */
  reason: string
  onReasonChange: (value: string) => void
}

/**
 * The duty-extension / undertime question asked when an End of Duty's hours
 * differ from the prescribed hours. Shared by the filing form and the End edit
 * form so both post the same fields: extension_reason + relief_arrived, or
 * undertime_reason + undertime_relief_arrived, plus prescribed_hours.
 */
export default function EndReportFields({ kind, prescribedHours, reason, onReasonChange }: Props) {
  if (kind === 'extension') {
    return (
      <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-3">
        <p className="text-sm font-medium text-amber-800">
          ⚠ Exceeds prescribed {prescribedHours} hrs — please complete the Duty Extension below.
        </p>
        <div>
          <label className="block text-xs font-medium text-amber-900 mb-1">
            Reason for Extension <span className="text-red-500">*</span>
          </label>
          <Textarea
            name="extension_reason"
            required
            maxLength={1000}
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            placeholder="e.g. Relief guard did not arrive on time"
            className="w-full border-amber-300 rounded-lg bg-white focus:ring-amber-400"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-amber-900 mb-2">
            Did the relief guard arrive?
          </label>
          <div className="flex gap-4">
            {YES_NO.map((opt) => (
              <label key={opt.value} className={`flex items-center gap-2 cursor-pointer ${TAP_ALWAYS}`}>
                <input type="radio" name="relief_arrived" value={opt.value} required className="peer sr-only" />
                <RadioDot color="amber" />
                <span className="text-sm text-amber-900">{opt.label}</span>
              </label>
            ))}
          </div>
        </div>
        <input type="hidden" name="prescribed_hours" value={prescribedHours ?? ''} />
      </div>
    )
  }
  if (kind === 'undertime') {
    return (
      <div className="mt-3 rounded-lg border border-sky-300 bg-sky-50 p-4 space-y-3">
        <p className="text-sm font-medium text-sky-800">
          ⚠ Below prescribed {prescribedHours} hrs — please complete the Undertime Report below.
        </p>
        <div>
          <label className="block text-xs font-medium text-sky-900 mb-1">
            Reason for Undertime <span className="text-red-500">*</span>
          </label>
          <Textarea
            name="undertime_reason"
            required
            maxLength={1000}
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            placeholder="e.g. Reliever arrived early, medical emergency"
            className="w-full border-sky-300 rounded-lg bg-white focus:ring-sky-400"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-sky-900 mb-2">
            Did the relief guard arrive?
          </label>
          <div className="flex gap-4">
            {YES_NO.map((opt) => (
              <label key={opt.value} className={`flex items-center gap-2 cursor-pointer ${TAP_ALWAYS}`}>
                <input type="radio" name="undertime_relief_arrived" value={opt.value} required className="peer sr-only" />
                <RadioDot color="sky" />
                <span className="text-sm text-sky-900">{opt.label}</span>
              </label>
            ))}
          </div>
        </div>
        <input type="hidden" name="prescribed_hours" value={prescribedHours ?? ''} />
      </div>
    )
  }
  return null
}
