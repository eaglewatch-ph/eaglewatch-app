'use client'

// components/movements/MovementViewSheet.tsx
//
// "View →" trigger + chrome around the shared MovementDetailsBody. Renders as
// a centered popup Dialog (was a right-side slide-out Sheet, which looked
// cramped on mobile). The Dialog is full-width-minus-margin on phones and
// caps at max-w-lg on desktop — a clean popup on both. The body itself
// (fields, lazy typed-details fetch, action links) lives in
// MovementDetailsBody so it can also be re-rendered inline by
// MovementExpandedPanel / the mobile card's expand panel.

import { useState } from 'react'
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from '@/components/ui/dialog'
import type { Row } from '@/app/dashboard/admin/deployment/guard-movement/GuardMovementSection'
import MovementChip from '@/components/movements/MovementChip'
import MovementDetailsBody from '@/components/movements/MovementDetailsBody'
import { statusPill } from '@/components/admin/queue-page/tokens'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

interface Props {
  row: Row
  /** Pass-through to MovementDetailsBody — see its own doc comment. Also
   *  drives this component's own DialogTitle guard-name link below. Default
   *  true (today's admin behavior). */
  viewerIsAdmin?: boolean
  /** Pass-through to MovementDetailsBody — see its own doc comment. Also
   *  drives this component's own DialogTitle guard-name link below. */
  guardProfileBase?: string | null
  /** Pass-through to MovementDetailsBody — see its own doc comment. Gates the
   *  Change Status block inside the sheet. Defaults to false (fail closed). */
  canEdit?: boolean
  /** Pass-through to MovementDetailsBody (whether the viewer may act on an auto-filed Resignation). Defaults to false (fail closed). */
  canActOnAutoFiledResignation?: boolean
  /** Pass-through to MovementDetailsBody: hide its Change Status block (Records: status changes live in the
   *  Action menu's "Change status…"). Default false. */
  hideChangeStatus?: boolean
  /** Optional custom trigger element (wrapped in DialogTrigger asChild).
   *  Defaults to the small "View →" text button used across the queue. */
  trigger?: React.ReactNode
}

export default function MovementViewSheet({
  row,
  viewerIsAdmin = true,
  guardProfileBase = '/dashboard/admin/human-resources/employees',
  canEdit = false,
  canActOnAutoFiledResignation = false,
  hideChangeStatus = false,
  trigger,
}: Props) {
  const [open, setOpen] = useState(false)
  const status = statusPill(row.review_status)

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger ?? (
          <button
            type="button"
            className={cn('text-[10px] text-blue-600 hover:underline', TAP_MD)}
          >
            View →
          </button>
        )}
      </DialogTrigger>

      <DialogContent className="max-h-[85dvh] overflow-y-auto p-0">
        <DialogHeader className="px-4 pt-4 space-y-1 text-left">
          <div className="flex items-center gap-2 flex-wrap">
            <MovementChip type={row.movement_type} asAwolUnverified={row.is_awol_unverified} />
            <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${status.cls}`}>
              {status.label}
            </span>
            {row.submitted_by_admin && (
              <span className="inline-block rounded-full bg-purple-100 text-purple-800 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide" title="Submitted by admin personnel">
                Admin
              </span>
            )}
            {row.duplicate_of && (
              <span className="inline-block rounded-full bg-rose-100 text-rose-800 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide" title="Duplicate of another row (same guard, type, date, detachment)">
                Duplicate
              </span>
            )}
          </div>
          <DialogTitle className="text-base mt-1">
            {row.guard_id && guardProfileBase ? (
              <a
                href={`${guardProfileBase}/${row.guard_id}`}
                className={cn('text-blue-700 hover:text-blue-900 hover:underline', TAP_MD, 'inline-flex items-center md:inline')}
              >
                {row.guard_name}
              </a>
            ) : (
              row.guard_name
            )}
          </DialogTitle>
          <DialogDescription>
            {row.guard_code && <span className="font-mono">{row.guard_code} · </span>}
            {row.detachment_name || '—'}
          </DialogDescription>
        </DialogHeader>

        <div className="px-4 pb-2">
          {/* Only mount the body (which triggers the lazy typed-details fetch)
              when the dialog is actually open. */}
          {open && (
            <MovementDetailsBody
              row={row}
              showHeader={false}
              showSubmitterReviewer={true}
              viewerIsAdmin={viewerIsAdmin}
              guardProfileBase={guardProfileBase}
              canEdit={canEdit}
              canActOnAutoFiledResignation={canActOnAutoFiledResignation}
              hideChangeStatus={hideChangeStatus}
            />
          )}
        </div>

        <DialogClose asChild>
          <button
            type="button"
            className={cn('mx-4 mb-4 text-sm px-4 py-2 bg-gray-100 text-gray-700 rounded-md hover:bg-gray-200', TAP_MD)}
          >
            Close
          </button>
        </DialogClose>
      </DialogContent>
    </Dialog>
  )
}
