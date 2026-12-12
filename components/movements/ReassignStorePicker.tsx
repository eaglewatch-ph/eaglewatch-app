'use client'

// The store picker of "Reassign to an open store" (3b-1 X2), shared by StoreClosedRevertDialog and the Guard Request dialog that
// morphs into it. Open stores only (invariant 9: the assignable set, never activeOnly:false); the server re-checks the pick.

import DetachmentPicker from '@/components/pickers/DetachmentPicker'

export const REASSIGN_LABEL = 'Reassign to an open store'
export const REASSIGN_TITLE = 'Reassign to an open store?'
export const REASSIGN_CONFIRM_LABEL = 'Put back and reassign'
export const REASSIGN_PENDING_LABEL = 'Reassigning…'
export const REASSIGN_DESCRIPTION =
  'The guard is put back first, without a store; then an Assignment Order moves them to the store you pick. '
  + 'These are two steps, so if the move cannot be filed the guard stays without a store until you reassign them.'

export default function ReassignStorePicker({ onPick }: { onPick: (detachmentId: string) => void }) {
  return (
    <div className="space-y-1">
      <label className="text-xs font-medium text-gray-700">
        Open store <span className="text-rose-600">*</span>
      </label>
      <DetachmentPicker
        name="reassign_detachment_id"
        onChange={(d) => onPick(d?.id ?? '')}
        searchOpts={{ activeOnly: true }}
        recentKey="revert-reassign"
      />
    </div>
  )
}
