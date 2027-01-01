// The phone layout: one card per store. Also the store title and group bar the table shares.
import Link from 'next/link'
import { TriangleAlert } from 'lucide-react'
import GroupHeaderLabel from '@/components/store-groups/GroupHeaderLabel'
import MoveToGroupButton from '@/components/store-groups/MoveToGroupButton'
import { UNGROUPED_LABEL } from '@/lib/store-groups/label'
import type { GroupRef } from '@/lib/store-groups/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addDaysPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { ShiftChip } from '../shift-status'
import { SHIFT_NAME, storeShifts, type ListedStore, type ShiftKey } from './board-logic'
import { DayOffLine, ShiftCell } from './ShiftCell'
import type { BoardContext } from './context'

/** A run of stores under one bar. `group` undefined = no bar (a filtered list names the group on each store). */
export type StoreRows = { key: string; group?: GroupRef | null; reliever?: string | null; stores: ListedStore[] }

export const shortDate = (date: string) => formatPhtDateTime(`${date}T12:00:00+08:00`, 'monthDay')

/** "Day shift, today", "Last night, Dec 29". */
export function shiftTitle(key: ShiftKey, ctx: BoardContext): string {
  if (key === 'LAST') return `${SHIFT_NAME.LAST}, ${shortDate(addDaysPHT(ctx.dateValue, -1))}`
  const when = ctx.viewing === 'today' ? (key === 'DS' ? ', today' : ', tonight') : `, ${shortDate(ctx.dateValue)}`
  return `${SHIFT_NAME[key]}${when}`
}

/** `reliever`: null = vacant (orange, a thing to do); undefined = not read, so nothing is said. */
export function GroupBar({ group, reliever, ctx }: { group: GroupRef | null; reliever?: string | null; ctx: BoardContext }) {
  const label = group
    ? <GroupHeaderLabel group={group} canEdit={ctx.canEditGroups} variant={ctx.layout === 'phone' ? 'mobile' : 'desktop'} tone="light" />
    : <span className="text-xs font-bold uppercase tracking-wide">{UNGROUPED_LABEL}</span>
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {label}
      {reliever === null ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-todo-bg px-2 py-0.5 text-xs font-semibold text-todo-fg">
          <TriangleAlert className="size-3" aria-hidden="true" />Reliever: vacant
        </span>
      ) : reliever !== undefined && <span className="text-xs">Reliever: <b>{reliever}</b></span>}
    </div>
  )
}

export function StoreTitle({ entry, showWhere, ctx }: { entry: ListedStore; showWhere: boolean; ctx: BoardContext }) {
  const { store, group, saName, targets } = entry
  const planetSports = ctx.client === 'planet-sports'
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        {ctx.isAdmin ? (
          <Link href={`/dashboard/admin/clients/detachments/${store.id}`}
            className={`inline-flex items-center break-words text-sm font-semibold text-info-fg hover:underline ${TAP_MD}`}>
            {store.name}
          </Link>
        ) : <p className="break-words text-sm font-semibold">{store.name}</p>}
        {showWhere && (
          <p className="text-xs text-muted-foreground">
            {group ? group.name ?? `Group ${group.storeGroup}` : UNGROUPED_LABEL} · {saName}
          </p>
        )}
      </div>
      {ctx.canEditGroups && (
        <MoveToGroupButton detachmentId={store.id} currentGroup={group?.storeGroup ?? null} targets={targets}
          triggerLabel={planetSports ? 'Assign' : 'Move'} title={planetSports ? 'Assign group' : 'Move to another group'} />
      )}
    </div>
  )
}

function StoreCard({ entry, night, filtered, ctx }: { entry: ListedStore; night: boolean; filtered: boolean; ctx: BoardContext }) {
  const { store } = entry
  const shifts = storeShifts(store, night)
  const full = (key: ShiftKey) => !filtered || entry.match.includes(key)
  return (
    <article id={`store-${store.id}`} className="space-y-3 rounded-lg border bg-card p-3">
      <StoreTitle entry={entry} showWhere={filtered} ctx={ctx} />
      {/* Matching shifts in full first, the others one line each. */}
      {shifts.filter((s) => full(s.key)).map(({ key, view }) => (
        <section key={key} className="space-y-1.5 border-t pt-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-muted-foreground">{shiftTitle(key, ctx)}</h3>
          <ShiftCell store={store} shiftKey={key} view={view} ctx={ctx} />
        </section>
      ))}
      {shifts.filter((s) => !full(s.key)).map(({ key, view }) => (
        <div key={key} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-muted-foreground">{shiftTitle(key, ctx)}</h3>
          {view.status === 'na' ? <span className="text-xs text-muted-foreground">No post</span> : <ShiftChip view={view} />}
        </div>
      ))}
      {!full('DS') && <DayOffLine store={store} isToday={ctx.viewing === 'today'} ctx={ctx} />}
    </article>
  )
}

export function StoreCards({ rows, night, filtered, ctx }: { rows: StoreRows[]; night: boolean; filtered: boolean; ctx: BoardContext }) {
  return (
    <div className="space-y-2">
      {rows.map(({ key, group, reliever, stores }) => (
        <div key={key} className="space-y-2">
          {group !== undefined && <div className="rounded-lg bg-muted px-3 py-1.5"><GroupBar group={group} reliever={reliever} ctx={ctx} /></div>}
          {stores.map((entry) => <StoreCard key={entry.store.id} entry={entry} night={night} filtered={filtered} ctx={ctx} />)}
        </div>
      ))}
    </div>
  )
}
