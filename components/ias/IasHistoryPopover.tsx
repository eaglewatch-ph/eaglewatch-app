'use client'
import { useEffect, useState } from 'react'
import { PlusCircle, Pencil, Trash2 } from 'lucide-react'
import { loadIasHistory } from '@/app/dashboard/admin/_ias/ias-history-action'
import type { IasHistoryEntry } from '@/lib/ias/history-query'
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

const OP_META: Record<IasHistoryEntry['op'], { label: string; Icon: typeof Pencil; cls: string }> = {
  insert: { label: 'Created', Icon: PlusCircle, cls: 'text-emerald-600 ring-emerald-200 bg-emerald-50' },
  update: { label: 'Edited', Icon: Pencil, cls: 'text-indigo-600 ring-indigo-200 bg-indigo-50' },
  delete: { label: 'Deleted', Icon: Trash2, cls: 'text-rose-600 ring-rose-200 bg-rose-50' },
}

/** Derives the human-readable label for a single history entry.
 *  Soft void/un-void are UPDATE ops that set/clear `voided_at` — they get
 *  their own labels instead of the generic "Edited". */
function entryLabel(e: IasHistoryEntry): string {
  if (e.op === 'update' && e.changed_fields?.includes('voided_at')) {
    return e.new_row?.voided_at ? 'Voided' : 'Un-voided'
  }
  return OP_META[e.op]?.label ?? 'Edited'
}

/** Returns true when the label already conveys the change (suppress the
 *  "Changed: …" detail line to avoid redundancy). */
function suppressChangedFields(e: IasHistoryEntry): boolean {
  if (e.op === 'update' && e.changed_fields?.includes('voided_at')) return true
  return false
}

// Relative timestamp ("2h ago"), anchored to render time. Client-only dialog
// (history loads after mount), so no SSR hydration mismatch.
function relativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (isNaN(then)) return ''
  const diffMs = then - Date.now()
  const rtf = new Intl.RelativeTimeFormat('en-PH', { numeric: 'auto' })
  const abs = Math.abs(diffMs)
  const min = 60_000, hr = 3_600_000, day = 86_400_000
  if (abs < hr) return rtf.format(Math.round(diffMs / min), 'minute')
  if (abs < day) return rtf.format(Math.round(diffMs / hr), 'hour')
  if (abs < 30 * day) return rtf.format(Math.round(diffMs / day), 'day')
  return new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' } as Intl.DateTimeFormatOptions)
}

export function IasHistoryPopover({ iasId, onClose }: { iasId: string; onClose: () => void }) {
  const [entries, setEntries] = useState<IasHistoryEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    loadIasHistory(iasId).then((r) => {
      if (!active) return
      if (r.ok) setEntries(r.entries)
      else setError(r.error)
    })
    return () => { active = false }
  }, [iasId])

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent aria-describedby={undefined} className="max-h-[80dvh] overflow-y-auto overscroll-contain sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Change history</DialogTitle>
        </DialogHeader>

        {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}
        {!entries && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
        {entries && entries.length === 0 && <p className="text-sm text-muted-foreground">No history.</p>}

        {entries && entries.length > 0 && (
          <ol className="relative space-y-4 border-l border-gray-200 pl-5">
            {entries.map((e) => {
              const meta = OP_META[e.op] ?? OP_META.update
              const { Icon } = meta
              const label = entryLabel(e)
              const hideFields = suppressChangedFields(e)
              return (
                <li key={e.id} className="relative">
                  <span
                    className={`absolute -left-[1.6rem] flex size-5 items-center justify-center rounded-full ring-1 ${meta.cls}`}
                    aria-hidden="true"
                  >
                    <Icon className="size-3" />
                  </span>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="min-w-0 text-xs font-medium text-gray-700">{label}</span>
                    <time
                      dateTime={e.changed_at}
                      title={formatPhtDateTime(new Date(e.changed_at), 'medium')}
                      className="shrink-0 text-xs text-muted-foreground tabular-nums"
                    >
                      {relativeTime(e.changed_at)}
                    </time>
                  </div>
                  {!hideFields && e.changed_fields && e.changed_fields.length > 0 && (
                    <p className="mt-0.5 text-xs break-words text-gray-500">Changed: {e.changed_fields.join(', ')}</p>
                  )}
                </li>
              )
            })}
          </ol>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
