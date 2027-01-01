'use client'

import { StatusChip } from '@/components/ui/status-chip'
import { storeSaNames, type TerritoryListStore } from '@/lib/sa-territories/store-list'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { kmValue, pendingText, rollupState } from './figures'
import StoreDetail, { type StoreListCtx } from './StoreDetail'

/** One store in the list; opening it shows its detail under it. `showSa` names the SA (the All stores view, Needs review). */
export default function StoreRow({ store, ctx, showSa }: { store: TerritoryListStore; ctx: StoreListCtx; showSa: boolean }) {
  const open = ctx.openStoreId === store.id
  const roll = store.roll
  const state = rollupState(ctx.rollup)
  const saText = store.savedSaName ? `Saved name: ${store.savedSaName}` : showSa ? storeSaNames(store, ctx.saNames).join(' and ') : ''
  const movedFrom = store.movedFrom
  const movedText = !movedFrom
    ? null
    : movedFrom.kind === 'sa'
      ? (ctx.saNames.get(movedFrom.employeeId) ?? 'Unknown SA')
      : movedFrom.kind === 'label'
        ? movedFrom.label
        : 'No SA'
  const unfilled = roll?.vacancies ?? 0

  return (
    <li data-testid="store-row" data-store-id={store.id} className="border-t">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => ctx.onToggleStore(store.id)}
        className={cn(TAP_ALWAYS, 'grid w-full grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 px-3 py-2 text-left text-sm hover:bg-accent', open && 'bg-accent')}
      >
        <span className="min-w-0 break-words font-medium">{store.name}</span>
        <span className="tabular-nums">{kmValue(store.km)}</span>
        <span className="tabular-nums" title="Guards filled / required">
          {roll ? `${roll.slotsFilled}/${roll.slotsTotal}` : state === 'ready' ? '—' : pendingText(state)}
        </span>
        <span className="col-span-3 min-w-0 break-words text-xs text-muted-foreground">
          {[store.code, store.city, saText, store.hasLocation || store.assignee.kind === 'not_in_territories' ? null : 'No map location']
            .filter(Boolean)
            .join(' · ')}
        </span>
        {unfilled > 0 || ctx.noWindow.has(store.id) || movedText ? (
          <span className="col-span-3 flex flex-wrap gap-1">
            {unfilled > 0 ? (
              <StatusChip tone="warning" icon="attention">
                {unfilled} unfilled {unfilled === 1 ? 'post' : 'posts'}
              </StatusChip>
            ) : null}
            {ctx.noWindow.has(store.id) ? <StatusChip tone="warning">No shift times</StatusChip> : null}
            {movedText ? <StatusChip tone="info">From {movedText}</StatusChip> : null}
          </span>
        ) : null}
      </button>
      {open ? <StoreDetail store={store} ctx={ctx} /> : null}
    </li>
  )
}
