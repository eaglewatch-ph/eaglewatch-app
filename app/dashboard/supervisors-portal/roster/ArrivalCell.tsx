'use client'

// Roster arrival cell (PR5b). Renders the derived Arrival Sound-off pill for a
// guard with an open/derived arrival obligation, plus a relayed "Record
// Arrival" button for pending/overdue obligations. Sits ALONGSIDE the PR3
// movement ⚑ (rendered separately inside StatusBadge) — visually distinct: the
// arrival pill carries its own ⏱/✓ glyphs via ArrivalStatusPill.
//
// Receives ONLY plain data (movementId, guardName, the ArrivalStatus object) so
// it crosses the server→client boundary cleanly. The modal lives in this client
// module; on a successful record we safe-refresh to re-derive the status.

import { useState } from 'react'
import ArrivalStatusPill from '@/components/arrival-soundoff/ArrivalStatusPill'
import RecordArrivalModal from '@/components/arrival-soundoff/RecordArrivalModal'
import type { ArrivalStatus } from '@/lib/deployment-soundoff/arrival-status'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

export default function ArrivalCell({
  arrival,
  guardName,
  compact = false,
}: {
  arrival: { movementId: string; status: ArrivalStatus }
  guardName: string
  /** Table rows: a tighter top margin, and "Record Arrival" is 28px from md up. */
  compact?: boolean
}) {
  const [open, setOpen] = useState(false)
  const safeRefresh = useSafeRefresh()
  const { status, movementId } = arrival
  // Only pending/overdue meaningfully invite a relayed record; confirmed just
  // shows the pill.
  const canRecord = status.state === 'pending' || status.state === 'overdue'

  return (
    <span className={`flex flex-wrap items-center gap-1.5 ${compact ? 'mt-0.5' : 'mt-1'}`}>
      <ArrivalStatusPill status={status} />
      {canRecord && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className={`inline-flex items-center rounded border border-green-300 bg-white px-2 py-0.5 text-[11px] font-medium text-green-700 hover:bg-green-50 ${compact ? `md:h-7 ${TAP_MD}` : TAP_ALWAYS}`}
          title="Record (relayed) that this guard reported to post"
        >
          Record Arrival
        </button>
      )}
      <RecordArrivalModal
        open={open}
        onClose={() => setOpen(false)}
        movementId={movementId}
        guardName={guardName}
        onRecorded={() => { void safeRefresh() }} // the record revalidated nothing: this is the one repaint (probed; the cell stays mounted through it)
      />
    </span>
  )
}
