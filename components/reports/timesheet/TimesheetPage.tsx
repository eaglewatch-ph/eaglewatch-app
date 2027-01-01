'use client'

// The timesheet page on the client. The address holds everything: `half` and `sa` are read by the server (navigation), the rest is applied
// here and written without one.
import { useState, useTransition } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import { StatusChip } from '@/components/ui/status-chip'
import {
  filtersToParams, matchesAll, matchesBase, parseFilters, type Filters, type SaGroupRow, type WaitingItem,
} from '@/lib/timesheet/filters'
import { halfDates, halfLabel, nextHalf, prevHalf } from '@/lib/timesheet/half-month'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import CheckReadyStores from './CheckReadyStores'
import ExportPrint from './ExportPrint'
import MarksLegend from './MarksLegend'
import OneDayView from './OneDayView'
import SaGroup from './SaGroup'
import StoreList from './StoreList'
import TimesheetFilters from './TimesheetFilters'
import { WAITING_WHAT, WAITING_WHO } from './ToSettle'

export type TimesheetPageProps = {
  half: string
  currentHalf: string
  /** Set when the page opened on the half month just ended: the stores there that are not checked. */
  openedUnchecked: number | null
  /** The date One day opens on when the address names none. */
  defaultDay: string
  seesAll: boolean
  unknownSa: boolean
  groups: SaGroupRow[]
  saOptions: { id: string; name: string }[]
  waiting: WaitingItem[]
}

function WaitingList({ items, onOpen }: { items: WaitingItem[]; onOpen: (storeId: string) => void }) {
  return (
    <Panel title={`Waiting for an answer (${items.length})`}>
      <ul className="divide-y">
        {items.map((item) => (
          <li key={item.key} className="space-y-1 py-2 text-sm">
            <p className="flex flex-wrap items-center gap-2 break-words">
              <span className="font-semibold">{item.storeName}</span>
              {item.guardName && <span>{item.guardName}</span>}
              {item.date && <PhtDate ymd={item.date} />}
              {item.shift && <span>{item.shift === 'DS' ? 'Day shift' : 'Night shift'}</span>}
              {item.held && <StatusChip tone="warning">On hold</StatusChip>}
            </p>
            <p className="text-muted-foreground">
              {!item.what ? 'Waiting for an answer' : item.what === 'own_line' ? "An SA's own hours" : WAITING_WHAT[item.what]}. {WAITING_WHO[item.by]}
            </p>
            <Button type="button" variant="outline" className={TAP_MD} onClick={() => onOpen(item.storeId)}>
              {item.what === 'own_line' ? 'Review this line' : 'Open the store'}
            </Button>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

export default function TimesheetPage({
  half, currentHalf, openedUnchecked, defaultDay, seesAll, unknownSa, groups, saOptions, waiting,
}: TimesheetPageProps) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [pending, startTransition] = useTransition()
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  const [stale, setStale] = useState<Record<string, number>>({})
  const filters: Filters = { ...parseFilters(searchParams, { seesAll }), half }

  // Read from the address bar, not from the render: a debounced search can write after another change.
  const current = (): Filters => ({ ...parseFilters(new URLSearchParams(window.location.search), { seesAll }), half })
  /** For what only this page reads. */
  const show = (patch: Partial<Filters>) =>
    window.history.replaceState(null, '', `${pathname}?${filtersToParams({ ...current(), ...patch })}`)
  /** For the half month and the SA, which the server reads. */
  const go = (patch: Partial<Filters>) =>
    startTransition(() => router.push(`${pathname}?${filtersToParams({ ...current(), store: null, day: null, ...patch })}`))

  const stores = groups.flatMap((g) => g.stores)
  const matching = stores.filter((s) => matchesAll(s, filters))
  const ownLines: Record<string, string[]> = {}
  for (const item of waiting) {
    // An own line's key is `own|store|guard` (lib/timesheet/list.ts).
    if (item.what === 'own_line') (ownLines[item.storeId] ??= []).push(item.key.split('|')[2])
  }
  const list = { half, openId: filters.store, onOpen: (store: string | null) => show({ store }), ownLines, stale }
  const day = filters.day && halfDates(half).includes(filters.day) ? filters.day : defaultDay
  const year = half.slice(0, 4) === currentHalf.slice(0, 4) ? '' : `, ${half.slice(0, 4)}`

  return (
    <div className="space-y-6 px-4 py-4 md:space-y-8 md:px-6">
      <PageHeading title="McDonald's DTR" caption="Check the guards' hours per half month." />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="icon" className={TAP_ICON_MD} aria-label="Previous half month" onClick={() => go({ half: prevHalf(half) })}>
            <ChevronLeft aria-hidden="true" />
          </Button>
          <p className="text-base font-semibold">{halfLabel(half)}{year}</p>
          <Button type="button" variant="outline" size="icon" className={TAP_ICON_MD} aria-label="Next half month" disabled={half >= currentHalf} onClick={() => go({ half: nextHalf(half) })}>
            <ChevronRight aria-hidden="true" />
          </Button>
          <p role="status" className="text-sm text-muted-foreground">{pending ? 'Loading…' : ''}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedToggle
            label="View"
            options={[{ value: 'store', label: 'By store' }, { value: 'day', label: 'One day' }]}
            value={filters.view}
            onChange={(view) => show({ view, day: null })}
          />
          <MarksLegend />
        </div>
      </div>

      {openedUnchecked !== null && (
        <p className="text-sm">
          Opened on {halfLabel(half)} because {openedUnchecked} {openedUnchecked === 1 ? 'store is' : 'stores are'} not checked yet.{' '}
          <Button type="button" variant="link" className={`${TAP_MD} px-0 text-link`} onClick={() => go({ half: currentHalf })}>
            Show {halfLabel(currentHalf)}
          </Button>
        </p>
      )}

      {unknownSa ? (
        <EmptyState
          kind="nothing-yet"
          message="This Security Assistant has no McDonald's stores."
          action={<Button type="button" variant="outline" className={TAP_MD} onClick={() => go({ sa: null })}>Show all SAs</Button>}
        />
      ) : !stores.length && !seesAll ? (
        <EmptyState kind="nothing-yet" message="No McDonald's store is assigned to you." />
      ) : (
        <>
          <TimesheetFilters
            filters={filters}
            seesAll={seesAll}
            saOptions={saOptions}
            stores={stores}
            shown={matching.length}
            onShow={show}
            onGo={go}
          />
          <ExportPrint query={filtersToParams(filters).toString()} />
          {/* The head SA and head office check one SA at a time. All of that SA's stores: no search or chip narrows them. */}
          {filters.view !== 'day' && (!seesAll || filters.sa) && (
            <CheckReadyStores
              key={`${half}|${filters.sa}`}
              half={half}
              list={stores}
              onChecked={(ids) => setStale((was) => ({ ...was, ...Object.fromEntries(ids.map((id) => [id, (was[id] ?? 0) + 1])) }))}
            />
          )}
          {waiting.length > 0 && <WaitingList items={waiting} onOpen={(store) => show({ store, view: 'store' })} />}
          {!matching.length ? (
            stores.length ? (
              <EmptyState
                kind="no-match"
                message="No store matches these filters."
                onClearFilters={() => {
                  const cleared = { area: null, type: null, group: null, hand: false, status: null, q: '' }
                  if (filters.sa) go({ ...cleared, sa: null })
                  else show(cleared)
                }}
              />
            ) : (
              <EmptyState kind="nothing-yet" message="No McDonald's store to show for this half month." />
            )
          ) : filters.view === 'day' ? (
            <OneDayView half={half} date={day} stores={matching} onDate={(next) => show({ day: next })} />
          ) : (
            <div className="space-y-4">
              {groups.map((group) => {
                const inGroup = group.stores.filter((s) => matchesAll(s, filters))
                if (!inGroup.length) return null
                if (group.kind === 'mine' || group.kind === 'covered') {
                  return (
                    <section key={group.key} className="space-y-2">
                      {group.kind === 'covered' && <h2 className="text-base font-semibold">{group.name} (read only)</h2>}
                      <StoreList stores={inGroup} {...list} />
                    </section>
                  )
                }
                // One SA chosen, or the store named in the address: open without a press.
                const open = openGroups[group.key] ?? (groups.length === 1 || inGroup.some((s) => s.id === filters.store))
                return (
                  <SaGroup
                    key={group.key}
                    name={group.name}
                    stores={group.stores.filter((s) => matchesBase(s, filters))}
                    shown={inGroup}
                    open={open}
                    onToggle={() => setOpenGroups((was) => ({ ...was, [group.key]: !open }))}
                    list={list}
                  />
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}
