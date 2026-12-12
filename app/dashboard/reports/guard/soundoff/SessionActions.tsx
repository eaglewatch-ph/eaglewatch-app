'use client'

import Link from 'next/link'
import DeleteSoundoffButton from './DeleteSoundoffButton'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { SessionControls } from '@/lib/soundoff/session-controls'

// The Edit / Delete controls of one History session, shared by the table row, the day-off row and the mobile card.
// One group = today's single control; several groups = per-leg controls labelled Start / End (the legs have different
// rights, or are staff-editable: lib/soundoff/session-controls). A covering supervisor's leg shows Edit only.
export default function SessionActions({
  controls,
  variant,
}: {
  controls: SessionControls
  /** `table`: inside the `hidden md:block` desktop table (TAP_MD is inert there); `card`: the thumb-reachable mobile footer. */
  variant: 'table' | 'card'
}) {
  const { groups } = controls
  if (groups.length === 0) return <span className="text-xs text-gray-300">—</span>
  const linkCls = variant === 'card'
    ? `inline-flex items-center text-xs text-blue-600 hover:text-blue-800 hover:underline ${TAP_MD}`
    : `block text-xs text-blue-600 hover:text-blue-800 hover:underline ${TAP_MD}`
  return (
    <div className="flex flex-col items-end gap-1">
      {groups.map((g) => (
        <div key={g.id} className="inline-flex items-center gap-3" data-leg={g.leg}>
          {g.label && <span className="text-[10px] uppercase tracking-wide text-gray-400">{g.label}</span>}
          {g.canEdit && (
            <Link
              href={`/dashboard/reports/guard/soundoff/${g.id}/edit`}
              aria-label={g.label ? `Edit ${g.label}` : undefined}
              className={linkCls}
            >
              Edit
            </Link>
          )}
          {g.canDelete && <DeleteSoundoffButton id={g.id} />}
        </div>
      ))}
    </div>
  )
}
