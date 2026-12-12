'use client'
// components/movements/SystemFiledBadge.tsx
//
// [X1] The one badge every Guard Movement surface (queue, detail page, records, tracker, profile history) shows on a
// row the system actor filed, so the actor alone never mislabels it:
//   - "Roster import"     the roster import filed it (an out-movement, or a return to duty);
//   - "Auto-closed leave" the stale-leave sweep filed the assignment order that closed an overdue leave;
//   - nothing             a person filed it, or another cron (the AWOL flip, …) did.
// Keyed on lib/movements/system-filed.ts (submitted_by + notes, both RLS-readable), never on provenance tables.
// The wording lives in lib/movements/system-filed-copy.ts: a Server Component needs it too, and cannot call a function
// exported from this 'use client' file.
// The tap text tells the truth about editing: a roster-import RETURN cannot be edited (correct the roster sheet instead);
// the import's out-movements (leave, AWOL, …) stay editable, so they only say where they came from.
// A tap / hover / keyboard explanation uses the house popover (InfoPopover), so it works on a phone. The badge sits in
// rows that toggle on click, so it swallows its own clicks and keys.

import { InfoPopover } from '@/components/admin/deployment-stats/InfoPopover'
import type { SystemFiledRow } from '@/lib/movements/system-filed'
import { systemFiledBadgeCopy } from '@/lib/movements/system-filed-copy'
import { cn } from '@/lib/utils'

/** `large` (opt-in, default off): 12 px text for the phone card's Details. */
export default function SystemFiledBadge({ row, className, large = false }: { row: SystemFiledRow; className?: string; large?: boolean }) {
  const copy = systemFiledBadgeCopy(row)
  if (!copy) return null
  return (
    <span
      className={cn('inline-flex', className)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <InfoPopover
        trigger={copy.label}
        label={`${copy.label} — show what this means`}
        contentLabel={`About the ${copy.label.toLowerCase()} badge`}
        text={copy.text}
        note={copy.note}
        align="start"
        triggerClassName={`inline-flex items-center rounded-full bg-indigo-50 px-2 py-0.5 ${large ? 'text-xs' : 'text-[10px]'} font-medium uppercase tracking-wide text-indigo-800 ring-1 ring-indigo-200 hover:bg-indigo-100`}
      />
    </span>
  )
}
