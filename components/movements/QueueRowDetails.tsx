'use client'

// components/movements/QueueRowDetails.tsx
//
// The Queue's ONE Details region (#2609 PR 3b-2a): the same MovementCardDetails the other tabs open (detachment, contact,
// position, report links, coverage, dates, who filed, flags), plus the full MovementDetailsBody (screening answers, file links,
// review, Change Status). The shell renders `expandedContent` TWICE per row (table copy + card copy), so the region id comes from
// useId, never from the row id.

import { useId } from 'react'
import type { Row } from '@/lib/movements/types'
import MovementCardDetails from '@/components/movements/MovementCardDetails'

export default function QueueRowDetails({
  row,
  canEdit,
  canActOnAutoFiledResignation,
  today,
  extra,
}: {
  row: Row
  canEdit: boolean
  canActOnAutoFiledResignation: boolean
  /** The server-computed PHT date (day-count flags). */
  today: string
  /** Queue-only items after the shared region (the "View leave →" link, the deployed tags). */
  extra?: React.ReactNode
}) {
  const id = useId()
  return (
    <>
      <MovementCardDetails
        row={row}
        tab="queue"
        id={id}
        viewerIsAdmin
        guardProfileBase="/dashboard/admin/human-resources/employees"
        canEdit={canEdit}
        canActOnAutoFiledResignation={canActOnAutoFiledResignation}
        basePath="/dashboard/admin/deployment/guard-movement"
        today={today}
      />
      {extra}
    </>
  )
}
