'use client'

// Soft / Hard copy badges inside one GuardDocGrid cell (supervisor portal): the badges of both lanes, "Mark original collected" on a
// document whose original is still with the guard, and the supervisor's undo of THEIR OWN collected mark. Plain-data props; the grid
// owns the dialog (PromiseDialog mode 'collected') behind `onMarkCollected`.

import CopyBadgeStrip from '@/components/doc201/CopyBadgeStrip'
import { UndoPromiseButton } from '@/components/doc201/PromiseControls'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'

export type GridCopyProps = {
  /** `${guardId}:${docKey}` -> projection rows of that cell (pending lane first). */
  byCell: Record<string, CopyStatusRow[]>
  /** Server PHT day. */
  today: string
  /** The signed-in user's profiles.id: only the supervisor who recorded a collected mark sees its Undo. */
  viewerUserId?: string | null
  /** Opens the "Mark original collected" dialog; absent = the audience may not mark (read-only badges). */
  onMarkCollected?: (guardId: string, docKey: string) => void
}

export default function CopyCellExtras({ guardId, docKey, copy }: { guardId: string; docKey: string; copy: GridCopyProps }) {
  const rows = copy.byCell[`${guardId}:${docKey}`]
  if (!rows || rows.length === 0) return null
  const active = rows.filter((r) => r.lane_state === 'active')
  const canMark = !!copy.onMarkCollected && active.some((r) => r.possession === 'with_guard')
  const own = active.filter((r) =>
    r.possession === 'with_supervisor' && r.promise_kind === 'collected' && r.promise_ledger_id != null
    && !!copy.viewerUserId && r.promise_recorded_by === copy.viewerUserId)
  return (
    <span className="mt-1 flex flex-col items-start gap-0.5">
      <CopyBadgeStrip rows={rows} today={copy.today} />
      {canMark && (
        <button
          type="button" onClick={() => copy.onMarkCollected!(guardId, docKey)}
          className="w-fit text-[11px] font-medium text-blue-700 hover:underline inline-flex items-center min-h-[44px] -mt-[10px] -mb-[10px] md:min-h-0 md:mt-0 md:mb-0 touch-manipulation"
        >
          Mark original collected
        </button>
      )}
      {own.map((r) => <UndoPromiseButton key={r.promise_ledger_id} ledgerId={r.promise_ledger_id!} kind="collected" label="Undo collected" />)}
    </span>
  )
}
