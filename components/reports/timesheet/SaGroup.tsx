'use client'

// One SA's folded line for the head SA and head office; opening it shows that SA's stores.
import { useId } from 'react'
import { ChevronDown } from 'lucide-react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { groupTotals, type ListStore } from '@/lib/timesheet/filters'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import StoreList, { type StoreListProps } from './StoreList'

export default function SaGroup({ name, stores, shown, open, onToggle, list }: {
  name: string
  /** What the line counts: the SA's stores in the chosen area, type and group. */
  stores: ListStore[]
  /** What opens: those the search and status also match. */
  shown: ListStore[]
  open: boolean
  onToggle: () => void
  list: StoreListProps
}) {
  const panelId = useId()
  const t = groupTotals(stores)
  return (
    <section className="space-y-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
        className={cn(TAP_ALWAYS, 'flex w-full items-start gap-2 rounded-lg border bg-card p-3 text-left')}
      >
        <ChevronDown aria-hidden="true" className={cn('mt-1 size-4 shrink-0 transition-transform', !open && '-rotate-90')} />
        <span className="min-w-0 flex-1 break-words">
          <span className="block text-base font-semibold">{name}</span>
          <span className="block text-sm text-muted-foreground">
            {t.stores} {t.stores === 1 ? 'store' : 'stores'} · {t.checked} checked · {t.ready} ready to check · {t.lookAgain} to look
            at again · {t.toSettle} to settle · {t.handDays} {t.handDays === 1 ? 'day' : 'days'} set by hand ·{' '}
            {t.lastChecked ? <>last checked <PhtDate instant={t.lastChecked} month="short" /></> : 'nothing checked yet'}
          </span>
          {shown.length !== stores.length && (
            <span className="block text-sm text-muted-foreground">{shown.length} of them {shown.length === 1 ? 'matches' : 'match'} the filters.</span>
          )}
        </span>
      </button>
      <div id={panelId} hidden={!open}>{open && <StoreList stores={shown} {...list} />}</div>
    </section>
  )
}
