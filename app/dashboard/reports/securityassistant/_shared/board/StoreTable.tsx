// The laptop layout: Store | Last night | Day shift | Night shift. The store column stays put while the table scrolls sideways.
import { Fragment } from 'react'
import { addDaysPHT } from '@/lib/datetime/pht'
import type { ShiftView } from '@/lib/soundoff/shift-board'
import type { DetachmentStatus } from '../soundoff-page-data'
import { ShiftChip } from '../shift-status'
import { SHIFT_NAME, showsLastNight, type ShiftKey } from './board-logic'
import { DayOffLine, ShiftCell } from './ShiftCell'
import { GroupBar, StoreTitle, shortDate, type StoreRows } from './StoreCard'
import type { BoardContext } from './context'

const HEADING: Record<ShiftKey, string> = { LAST: SHIFT_NAME.LAST, DS: 'Day shift (DS)', NS: 'Night shift (NS)' }

function viewOf(store: DetachmentStatus, key: ShiftKey): ShiftView | null {
  if (key === 'DS') return store.dsShift
  if (key === 'NS') return store.nsShift
  return showsLastNight(store.lastNight) ? store.lastNight : null
}

export function StoreTable({ rows, columns, filtered, ctx }: { rows: StoreRows[]; columns: ShiftKey[]; filtered: boolean; ctx: BoardContext }) {
  return (
    <div className="overflow-x-auto rounded-lg border bg-card">
      <table className="w-full table-fixed text-sm" style={{ minWidth: `${11 + columns.length * 15}rem` }}>
        <thead className="bg-muted text-left text-xs">
          <tr>
            <th scope="col" className="sticky left-0 z-10 w-44 bg-muted px-3 py-2">Store</th>
            {columns.map((key) => (
              <th key={key} scope="col" className="px-3 py-2">
                {HEADING[key]}
                <span className="block font-normal text-muted-foreground">{shortDate(key === 'LAST' ? addDaysPHT(ctx.dateValue, -1) : ctx.dateValue)}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, group, reliever, stores }) => (
            <Fragment key={key}>
              {group !== undefined && (
                <tr className="bg-muted">
                  <td colSpan={columns.length + 1} className="px-3 py-1.5">
                    <div className="sticky left-3 w-fit"><GroupBar group={group} reliever={reliever} ctx={ctx} /></div>
                  </td>
                </tr>
              )}
              {stores.map((entry) => (
                <tr key={entry.store.id} id={`store-${entry.store.id}`} className="border-t align-top">
                  <th scope="row" className="sticky left-0 z-10 border-r bg-card px-3 py-2 text-left font-normal">
                    <StoreTitle entry={entry} showWhere={filtered} ctx={ctx} />
                  </th>
                  {columns.map((column) => {
                    const view = viewOf(entry.store, column)
                    return (
                      <td key={column} className="px-3 py-2">
                        {!view ? <span className="text-xs text-muted-foreground">—</span>
                          : !filtered || entry.match.includes(column) ? <ShiftCell store={entry.store} shiftKey={column} view={view} ctx={ctx} />
                            : (
                              <>
                                {view.status === 'na' ? <span className="text-xs text-muted-foreground">No post</span> : <ShiftChip view={view} />}
                                {column === 'DS' && <DayOffLine store={entry.store} isToday={ctx.viewing === 'today'} ctx={ctx} />}
                              </>
                            )}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  )
}
