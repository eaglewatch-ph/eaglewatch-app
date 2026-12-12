// components/movements/ClosedStoreChip.tsx
//
// Closed-store checks (#1778, 3b-1 B3 + X3): the one chip that says "this store has closed" beside a store name, on the Borrowed tab (a
// loan's home store), the movement detail page and the Assignment Order form's store field (a pending movement that targets a store
// that has since closed). It is the StatusPill the detachments list already uses for the Terminated section (tone 'cancelled'), with the
// closing day after the label. No hooks and no clock read: the caller decides WHEN to show it (a terminated store), this only draws it.
// endDate is a YYYY-MM-DD `date` (null for a legacy undated termination): PhtDate, never a local-time format.

import StatusPill from '@/components/admin/queue-page/StatusPill'
import { PhtDate } from '@/components/datetime/PhtDate'

export default function ClosedStoreChip({
  label = 'Closed',
  endDate,
  definition,
}: {
  label?: string
  endDate: string | null
  /** Hover text; defaults to a plain statement that the store has closed. */
  definition?: string
}) {
  return (
    <StatusPill tone="cancelled" label={label} definition={definition ?? 'This store has closed.'}>
      {endDate ? (
        <span className="font-normal">
          <PhtDate ymd={endDate} />
        </span>
      ) : null}
    </StatusPill>
  )
}
