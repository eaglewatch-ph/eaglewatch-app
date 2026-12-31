'use client'

// Soft / Hard copies of ONE guard in the supervisor portal's GuardDocGrid: the "Copies" toggle under the guard's name (with what is still
// to collect or overdue) and the inline panel it opens, one line per document. A line is CopyCellExtras: the badges of both lanes, "Mark
// original collected" on a document whose original is still with the guard, and the supervisor's undo of THEIR OWN collected mark.
// Plain-data props; the grid owns the open state and the caller owns the dialog (PromiseDialog mode 'collected') behind `onMarkCollected`.

import { ChevronDown } from 'lucide-react'
import CopyBadgeStrip from '@/components/doc201/CopyBadgeStrip'
import { UndoPromiseButton } from '@/components/doc201/PromiseControls'
import { StatusChip } from '@/components/ui/status-chip'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { TAP_MD } from '@/lib/ui/tap-target'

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
    <span className="flex flex-col items-start gap-2 md:gap-1">
      <CopyBadgeStrip rows={rows} today={copy.today} />
      {canMark && (
        <button
          type="button" onClick={() => copy.onMarkCollected!(guardId, docKey)}
          className={`inline-flex w-fit items-center text-xs font-medium text-link hover:underline ${TAP_MD}`}
        >
          Mark original collected
        </button>
      )}
      {own.map((r) => <UndoPromiseButton key={r.promise_ledger_id} ledgerId={r.promise_ledger_id!} kind="collected" label="Undo collected" />)}
    </span>
  )
}

/** The guard's documents that have copy rows, in grid order. Every grid document counts, also one whose column the document selection
 *  hides; the other 201 record types in the projection have no column and stay out. */
export function guardCopyKeys(guardId: string, copy: GridCopyProps): Doc201GridKey[] {
  return DOC201_GRID_KEYS.filter((k) => (copy.byCell[`${guardId}:${k}`]?.length ?? 0) > 0)
}

export function CopiesToggle({ guardId, copy, open, panelId, onToggle }: {
  guardId: string
  copy: GridCopyProps
  open: boolean
  panelId: string
  onToggle: () => void
}) {
  const keys = guardCopyKeys(guardId, copy)
  if (keys.length === 0) return null
  // Documents, not lanes: a pending renewal and the version on file are one document. A cancelled renewal asks for nothing.
  const count = (test: (r: CopyStatusRow) => boolean) =>
    keys.filter((k) => copy.byCell[`${guardId}:${k}`].some((r) => r.lane_state === 'active' && test(r))).length
  const toCollect = count((r) => r.possession === 'with_guard')
  const overdue = count((r) => r.deadline === 'overdue')
  return (
    <button
      type="button" onClick={onToggle} aria-expanded={open} aria-controls={open ? panelId : undefined}
      className={`group inline-flex w-fit flex-wrap items-center gap-1.5 text-left text-xs font-medium text-link ${TAP_MD}`}
    >
      <span className="inline-flex items-center gap-1 group-hover:underline">
        Copies
        <ChevronDown className={`size-3.5 shrink-0 ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </span>
      {toCollect > 0 && <StatusChip tone="warning" icon="attention">{toCollect} to collect</StatusChip>}
      {overdue > 0 && <StatusChip tone="danger">{overdue} overdue</StatusChip>}
    </button>
  )
}

export function CopiesPanel({ guardId, copy, id }: { guardId: string; copy: GridCopyProps; id: string }) {
  return (
    <ul id={id} className="divide-y rounded-md bg-muted px-3 text-left">
      {guardCopyKeys(guardId, copy).map((k) => (
        <li key={k} className="flex items-start gap-3 py-2">
          <span className="w-24 shrink-0 text-xs font-medium text-foreground">{DOC201_GRID_SHORT_LABELS[k]}</span>
          <div className="min-w-0 flex-1">
            <CopyCellExtras guardId={guardId} docKey={k} copy={copy} />
          </div>
        </li>
      ))}
    </ul>
  )
}
