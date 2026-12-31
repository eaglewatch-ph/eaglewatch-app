'use client'

import { useState, useEffect } from 'react'
import { ChevronRight, LoaderCircle } from 'lucide-react'
import { getSlotHistory, type SlotHistoryRow } from './slot-actions'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { historySideLabel } from '@/lib/manpower/guard-name'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { useIsMobile } from '@/lib/use-is-mobile'
import { cn } from '@/lib/utils'

const ACTION_COLORS: Record<string, string> = {
  assign:   'bg-success-solid',
  remove:   'bg-destructive',
  reassign: 'bg-link',
  swap:     'bg-warning-icon',
}

const SLOT_LABELS: Record<number, string> = {
  1: 'Slot 1', 2: 'Slot 2', 3: 'Slot 3', 4: 'Slot 4', 5: 'Reliever',
}

interface Props {
  detachmentId: string
  branchName: string
  onClose: () => void
  /** Gets the focus back when the panel closes (its trigger is not a Radix trigger). */
  returnFocusTo?: HTMLElement | null
}

export default function BranchHistoryModal({ detachmentId, branchName, onClose, returnFocusTo }: Props) {
  const isPhone = useIsMobile()
  // null = still reading.
  const [rows, setRows] = useState<SlotHistoryRow[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    // A server action REJECTS (out-of-scope throw, or a deploy invalidating
    // the action id) — without the catch the spinner never stops.
    getSlotHistory(detachmentId)
      .then((data) => setRows(data))
      .catch(() => setFailed(true))
  }, [detachmentId, attempt])

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose() }}>
      {/* The name carries the branch; the visible title and line below show the two apart. */}
      <SheetContent side={isPhone ? 'bottom' : 'right'} aria-labelledby={undefined}
        aria-label={`Guard assignment history — ${branchName}`}
        onCloseAutoFocus={(e) => { e.preventDefault(); returnFocusTo?.focus() }}
        className={cn('gap-0', isPhone ? 'max-h-[85dvh] rounded-t-2xl' : 'w-[480px] max-w-[calc(100vw-2rem)] sm:max-w-[calc(100vw-2rem)]')}>
        <SheetHeader className="border-b pr-16">
          <SheetTitle>Guard assignment history</SheetTitle>
          <SheetDescription className="break-words">{branchName}</SheetDescription>
        </SheetHeader>

        {/* Timeline */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {failed ? (
            <LoadFailedAlert what="the history" onRetry={() => { setFailed(false); setAttempt((n) => n + 1) }} />
          ) : rows === null ? (
            <div role="status" className="flex items-center justify-center py-12">
              <LoaderCircle className="size-5 animate-spin text-muted-foreground" aria-hidden="true" />
              <span className="sr-only">Loading…</span>
            </div>
          ) : rows.length === 0 ? (
            <div className="text-center py-12 text-muted-foreground text-sm">No changes recorded yet.</div>
          ) : (
            <div className="relative">
              {/* Vertical line */}
              <div className="absolute left-[7px] top-2 bottom-2 w-px bg-border" />
              {rows.some((r) => r.phones_unavailable) && (
                <p className="text-xs text-warning-fg mb-3 pl-6">Phone numbers are unavailable right now; names are shown without them.</p>
              )}

              <div className="space-y-4">
                {rows.map((r) => {
                  const dotColor = ACTION_COLORS[r.action] ?? 'bg-muted-foreground'
                  // A name-less number (migration B) reads "(no name)", not the em dash that means "nobody there".
                  // When the phone read failed, a blank name on a side that holds someone is a hidden number, not nobody.
                  const unavailable = !!r.phones_unavailable
                  const oldName = historySideLabel(r.old_guard_name, r.old_guard_phone, { phonesUnavailable: unavailable, sideEmpty: r.action === 'assign' })
                  const newName = historySideLabel(r.new_guard_name, r.new_guard_phone, { phonesUnavailable: unavailable, sideEmpty: r.action === 'remove' })
                  return (
                    <div key={r.id} className="flex gap-4 relative">
                      {/* Dot */}
                      <div className={cn('w-3.5 h-3.5 rounded-full flex-shrink-0 mt-0.5 z-10 ring-2 ring-background', dotColor)} />

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap mb-0.5">
                          <StatusChip tone="neutral">{SLOT_LABELS[r.slot_number] ?? `Slot ${r.slot_number}`}</StatusChip>
                          <span className="text-xs font-semibold capitalize text-muted-foreground">{r.action}</span>
                        </div>

                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="min-w-0 break-words text-sm font-semibold text-muted-foreground">{oldName}</span>
                          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0 break-words text-sm font-semibold text-foreground">{newName}</span>
                        </div>

                        <p className="text-xs text-muted-foreground mt-0.5"><PhtDateTime value={r.changed_at} preset="medium" /></p>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
