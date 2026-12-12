'use client'

import type { ActiveLeave } from './types'
import {
  isComplianceScreeningRequired,
  mapLeaveTypeForCompliance,
} from '@/lib/leave/compliance'
import ScreeningCriteria, {
  type ScreeningBundle,
  type ScreeningConfig,
} from '../shared/ScreeningCriteria'

// Tab 2 of the Request Back to Duty form. Renders the auto-derived "Initial
// Screening" panel plus the shared ScreeningCriteria component (the four
// policy criteria, also used on the leave-filing forms). The criteria are
// pre-filled from the original leave filing and remain editable here.
export default function PolicyScreeningTab({
  activeLeave,
  leaveDuration,
  bundle,
  config,
}: {
  activeLeave: ActiveLeave
  leaveDuration: number
  bundle: ScreeningBundle
  config: ScreeningConfig
}) {
  const screeningRequired = isComplianceScreeningRequired(
    mapLeaveTypeForCompliance(activeLeave?.movement_type ?? null),
  )

  return (
    <div className="space-y-3">
      {!screeningRequired && (
        <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Compliance screening only required for SL/EL/Pat/Mat. Fields below are
          optional for this leave type.
        </div>
      )}

      {/* Initial Screening — derived */}
      <div className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs space-y-1">
        <div className="font-semibold text-gray-700 uppercase tracking-wide mb-1">Initial Screening (auto)</div>
        <div><strong>Active leave:</strong> {activeLeave?.movement_type ?? '—'}</div>
        <div><strong>Start of Leave:</strong> {activeLeave?.effective_date ?? '—'}</div>
        <div><strong>End of Leave:</strong> {activeLeave?.expected_return ?? '—'}</div>
        <div><strong>Duration:</strong> {leaveDuration > 0 ? `${leaveDuration} day${leaveDuration === 1 ? '' : 's'}` : '—'}</div>
      </div>

      <ScreeningCriteria s={bundle} config={config} />
    </div>
  )
}
