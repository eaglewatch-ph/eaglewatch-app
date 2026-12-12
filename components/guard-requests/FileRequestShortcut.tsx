'use client'

// FileRequestShortcut — admin-side wrapper around the four guard-request
// forms, for when the GUARD IS ALREADY KNOWN (e.g. the employee profile).
// Renders the chosen form directly in the shared backdrop overlay with a
// Request Type dropdown at the top (default Vacation Leave) — no separate tile
// step, matching the queue's "+ New Request" flow. The guard is fixed here, so
// no change-guard control.
//
// The queue's "+ New Request" button (NewRequestButton) does the guard-pick
// step first, then this same type→form flow — both reuse RequestFormOverlay +
// RequestFormControlsContext so they stay identical.

import { useEffect, useState } from 'react'
import type { RefObject } from 'react'
import {
  type RequestType,
  RequestFormOverlay,
  useConsecDoPolicy,
  TILES,
} from '@/components/guard-requests/RequestTypeTiles'
import { RequestFormControlsContext } from '@/components/guard-requests/request-form-controls-context'
import RequestVacationLeaveForm from '@/components/guard-requests/forms/RequestVacationLeaveForm'
import RequestSwapDayOffForm from '@/components/guard-requests/forms/RequestSwapDayOffForm'
import RequestConsecutiveDayOffForm from '@/components/guard-requests/forms/RequestConsecutiveDayOffForm'
import RequestTransferForm from '@/components/guard-requests/forms/RequestTransferForm'

type Props = {
  open: boolean
  onClose: () => void
  guardId: string
  guardName: string
  guardCode: string
  detachmentId: string
  detachmentLabel: string
  /** Optional. Focus is restored to this element on close. */
  triggerRef?: RefObject<HTMLElement | null>
  userId: string
}

export default function FileRequestShortcut(props: Props) {
  const { open, onClose, guardId, guardName, guardCode, detachmentId, detachmentLabel, userId } = props
  const [activeType, setActiveType] = useState<RequestType>('vacation_leave')
  const allowsConsecDo = useConsecDoPolicy(detachmentId, open)

  // Reset to the default type whenever the modal re-opens.
  useEffect(() => { if (!open) setActiveType('vacation_leave') }, [open])

  if (!open) return null

  const common = {
    guardId, guardName, guardCode, detachmentId, detachmentLabel,
    onClose, onSuccess: onClose, userId,
  }

  const availableTypes = TILES.map((t) => ({
    value: t.type,
    label: t.label,
    disabled: t.type === 'consecutive_day_off' && allowsConsecDo === false,
  }))

  return (
    <RequestFormControlsContext.Provider
      value={{ currentType: activeType, availableTypes, onChangeType: setActiveType }}
    >
      <RequestFormOverlay onClose={onClose}>
        {activeType === 'vacation_leave'      && <RequestVacationLeaveForm {...common} />}
        {activeType === 'swap_day_off'        && <RequestSwapDayOffForm {...common} />}
        {activeType === 'consecutive_day_off' && <RequestConsecutiveDayOffForm {...common} allowsConsecDo={allowsConsecDo ?? false} />}
        {activeType === 'transfer'            && <RequestTransferForm {...common} />}
      </RequestFormOverlay>
    </RequestFormControlsContext.Provider>
  )
}
