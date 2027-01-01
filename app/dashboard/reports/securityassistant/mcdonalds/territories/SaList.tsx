'use client'

import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import { NEEDS_REVIEW_COLOR, TBD_COLOR, UNASSIGNED_COLOR } from '@/lib/sa-territories/palette'
import type { SaGroup, SaGroupSort, TerritoryListStore } from '@/lib/sa-territories/store-list'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { countText, figureText, LOADING_TEXT, regionBreakdown, rollupState, ROLLUP_FAILED_TEXT } from './figures'
import SaRow, { type SaRowModel } from './SaRow'
import type { StoreListCtx } from './StoreDetail'
import StoreRow from './StoreRow'

export type ListView = 'sa' | 'all'

const VIEWS = [
  { value: 'sa', label: 'By SA' },
  { value: 'all', label: 'All stores' },
] as const

const SORTS: { value: SaGroupSort; label: string }[] = [
  { value: 'stores', label: 'Most stores' },
  { value: 'max', label: 'Farthest store' },
  { value: 'avg', label: 'Average km' },
  { value: 'manhours', label: 'Most man-hours' },
  { value: 'unfilled', label: 'Most unfilled posts' },
  { value: 'name', label: 'Name' },
]

const END_GROUPS = ['unassigned', 'needs_review', 'not_in_territories'] as const

const sum = (rows: readonly SaRowModel[], pick: (g: SaGroup) => number | null): number | null =>
  rows.some((r) => pick(r.group) === null) ? null : rows.reduce((n, r) => n + (pick(r.group) ?? 0), 0)

/** The left column: the SAs with their stores, or every store once, and the totals. */
export default function SaList({
  rows,
  ctx,
  view,
  onView,
  sort,
  onSort,
  palette,
  hidden,
  onToggleHidden,
  onShowAll,
  openKey,
  onToggleKey,
  canCreateEmployee,
  inProposed,
  total,
  onClearFilters,
  landingKey,
}: {
  /** Already sorted. */
  rows: readonly SaRowModel[]
  ctx: StoreListCtx
  view: ListView
  onView: (v: ListView) => void
  sort: SaGroupSort
  onSort: (s: SaGroupSort) => void
  palette: ReadonlyMap<string, string>
  hidden: ReadonlySet<string>
  onToggleHidden: (key: string) => void
  onShowAll: () => void
  openKey: string | null
  onToggleKey: (key: string) => void
  canCreateEmployee: boolean
  inProposed: boolean
  total: { count: number; byRegion: Record<string, number>; change: { current: number; proposed: number; delta: number } | null }
  onClearFilters: () => void
  /** The viewer's own row, scrolled into view once. */
  landingKey: string | null
}) {
  const state = rollupState(ctx.rollup)
  const scroller = useRef<HTMLDivElement>(null)
  // First load only. The list's own scroll, never scrollIntoView: on a phone that would scroll the page past the map.
  useEffect(() => {
    const box = scroller.current
    const row = landingKey ? box?.querySelector<HTMLElement>(`[data-sa-key="${landingKey.replace(/"/g, '')}"]`) : null
    if (box && row) box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top
  }, [landingKey])

  const colorOf = (g: SaGroup) =>
    g.employeeId ? (palette.get(g.employeeId) ?? UNASSIGNED_COLOR) : g.kind === 'label' ? TBD_COLOR : g.kind === 'needs_review' ? NEEDS_REVIEW_COLOR : UNASSIGNED_COLOR

  const assigned = rows
    .filter((r) => r.group.kind === 'sa' || r.group.kind === 'label')
    .flatMap((r) => r.group.stores)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  const storeList = (stores: readonly TerritoryListStore[]) => (
    <ul>
      {stores.map((s) => (
        <StoreRow key={s.id} store={s} ctx={ctx} showSa />
      ))}
    </ul>
  )
  const totals = [
    `Day posts ${figureText(sum(rows, (g) => g.totals.dayPosts), state)}`,
    ...(ctx.client.dayOnly ? [] : [`night ${figureText(sum(rows, (g) => g.totals.nightPosts), state)}`]),
  ].join(', ')

  return (
    <section aria-label="SAs and their stores" data-testid="territory-stats" className="flex min-h-0 flex-1 flex-col">
      <h2 className="px-3 pt-2 text-sm font-semibold">{inProposed ? 'Stores per SA: today vs proposed' : 'Stores per SA'}</h2>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <SegmentedToggle label="List" options={VIEWS} value={view} onChange={onView} />
        <div className="flex flex-wrap items-center gap-2">
          {hidden.size > 0 ? (
            <Button type="button" variant="link" size="sm" className={cn(TAP_MD)} onClick={onShowAll}>
              Show all
            </Button>
          ) : null}
          {view === 'sa' ? (
            <select
              aria-label="Sort SAs by"
              value={sort}
              onChange={(e) => onSort(e.target.value as SaGroupSort)}
              className={cn(TAP_SELECT_MD, 'rounded-md border border-input bg-background px-2 text-sm')}
            >
              {SORTS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      </div>
      {state === 'loading' ? (
        <p role="status" className="px-3 py-1 text-xs text-muted-foreground">
          {LOADING_TEXT}
        </p>
      ) : null}
      {state === 'failed' ? (
        <p role="alert" className="px-3 py-1 text-sm text-danger-fg">
          {ROLLUP_FAILED_TEXT}
        </p>
      ) : null}
      <div ref={scroller} className="min-[760px]:min-h-0 min-[760px]:flex-1 min-[760px]:overflow-y-auto">
        {total.count === 0 ? <EmptyState kind="no-match" message="No stores match these filters" onClearFilters={onClearFilters} /> : null}
        {view === 'sa' ? (
          <ul>
            {rows.map((row) => (
              <SaRow
                key={row.group.key}
                row={row}
                ctx={ctx}
                color={colorOf(row.group)}
                shown={!hidden.has(row.group.key)}
                onToggleShown={onToggleHidden}
                open={openKey === row.group.key}
                onToggle={onToggleKey}
                canCreateEmployee={canCreateEmployee}
              />
            ))}
          </ul>
        ) : (
          <>
            {storeList(assigned)}
            {END_GROUPS.map((kind) => {
              const group = rows.find((r) => r.group.kind === kind)?.group
              return group && group.stores.length > 0 ? (
                <div key={kind} data-testid={`all-${kind}`}>
                  <h3 className="border-t bg-muted px-3 py-1 text-sm font-semibold">
                    {group.name} ({group.stores.length})
                  </h3>
                  {storeList(group.stores)}
                </div>
              ) : null
            })}
          </>
        )}
      </div>
      <div className="border-t px-3 py-2 text-sm" data-testid="total-row">
        <p className="font-semibold">
          Total: {total.change ? countText(total.change) : total.count} stores
        </p>
        <p className="text-xs text-muted-foreground">{regionBreakdown(total.byRegion)}</p>
        <p className="text-xs text-muted-foreground tabular-nums">
          {totals} · man-hours a day {figureText(sum(rows, (g) => g.totals.manHours), state)} · relievers{' '}
          {figureText(sum(rows, (g) => g.totals.relievers), state)} · unfilled posts {figureText(sum(rows, (g) => g.totals.unfilled), state)}
        </p>
      </div>
    </section>
  )
}
