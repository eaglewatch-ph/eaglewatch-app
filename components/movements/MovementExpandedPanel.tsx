'use client'

// components/movements/MovementExpandedPanel.tsx
//
// Inline-expansion panel for a Guard Movement row. Wraps the shared
// MovementDetailsBody in the same bordered-grey container that the Manpower
// Deviation expanded panels use, so a click-to-expand row in the GM queue
// surfaces the same fields the slide-out Sheet does — without the navigation
// cost of opening the full editor page.

import type { Row } from '@/app/dashboard/admin/deployment/guard-movement/GuardMovementSection'
import MovementDetailsBody from '@/components/movements/MovementDetailsBody'

type Props = {
  row: Row
  /** Pass-through to MovementDetailsBody — see its own doc comment. Default
   *  true (today's admin behavior). */
  viewerIsAdmin?: boolean
  /** Pass-through to MovementDetailsBody — see its own doc comment. */
  guardProfileBase?: string | null
  /** Pass-through to MovementDetailsBody — gates its Change Status block.
   *  Defaults to false (fail closed). */
  canEdit?: boolean
  /** Pass-through to MovementDetailsBody (whether the viewer may act on an auto-filed Resignation). Defaults to false (fail closed). */
  canActOnAutoFiledResignation?: boolean
}

export default function MovementExpandedPanel({
  row,
  viewerIsAdmin = true,
  guardProfileBase = '/dashboard/admin/human-resources/employees',
  canEdit = false,
  canActOnAutoFiledResignation = false,
}: Props) {
  // showHeader=false: the card / table row above already carries the
  //   MovementChip + status pill + guard name + code + detachment.
  // compact=true: also drops Position + Start/End dates because the card's
  //   row 4 shows the date, and Position is rarely the actionable signal
  //   for the inline view (visit the full editor for that).
  return (
    <div className="p-4 bg-gray-50 border-t border-gray-200">
      <MovementDetailsBody
        row={row}
        showHeader={false}
        compact={true}
        showSubmitterReviewer={false}
        viewerIsAdmin={viewerIsAdmin}
        guardProfileBase={guardProfileBase}
        canEdit={canEdit}
        canActOnAutoFiledResignation={canActOnAutoFiledResignation}
      />
    </div>
  )
}
