import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { NBSP } from '@/lib/ci-stats/format'
import type { CiStatsNow } from '@/lib/ci-stats/types'

export function OwnerWorkload({ owners, onPick, onViewAll, showTable, onToggleTable }: { owners: CiStatsNow['owners']; onPick: (userId: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const max = Math.max(1, ...owners.map((o) => o.open))
  const rows = [...owners].sort((a, b) => b.open - a.open)
  const unowned = rows.find((o) => o.user_id === null)
  // "Nobody owns the most open cases" read as "no-one has a backlog" when the truth was
  // the opposite — the unowned pile was the biggest. Name the group rather than the
  // absence of a person.
  const top = rows[0]
  const topLine = !top ? 'No open cases.'
    : top.user_id ? `${top.name ?? 'An owner'} owns the most open cases (${top.open}).`
    : `Unowned is the largest group of open cases (${top.open}).`
  const table = { columns: ['Owner', 'Open', 'Past target', 'Oldest (d)'], rows: rows.map((o) => [o.user_id ? (o.name ?? 'Owner') : 'Unowned', o.open, o.past_target, o.oldest_days]) }
  return (
    <ChartCard id="owners" title="Workload by owner" tag="internal" hint={<span>open cases</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText="No open cases."
      summary={topLine}>
      {/* No role="img" here. It would present the whole list as one atomic image and
          swallow the owner buttons' name and role. Each row already reads its owner
          name, open count and oldest-days as visible text, so nothing needs a new
          aria-label. */}
      <div className="grid gap-1.5">
        {/* The UNOWNED bar is deliberately NOT a button. `owner` is a uuid filter with no
            "is null" spelling, so clicking it called onPick(null), which CLEARS the owner
            filter — the exact opposite of what the bar promises, and indistinguishable
            from pressing the filter chip's ×. The drill list in CiDetailPanel already
            makes the same call (its Unassigned row carries no `drill`), so this is the
            card agreeing with its own drawer rather than a new rule. */}
        {rows.map((o) => {
          const body = (
            <>
              <span className="truncate">{o.user_id ? (o.name ?? 'Owner') : <i className="text-gray-500">Unowned</i>}</span>
              <span className="h-4 rounded bg-gray-100"><span className={`block h-full rounded ${o.user_id ? 'bg-blue-600' : 'bg-gray-400'}`} style={{ width: `${(o.open / max) * 100}%` }} /></span>
              <span className="tabular-nums"><b>{o.open}</b> <small className="text-gray-500">oldest {o.oldest_days}{NBSP}d</small></span>
            </>
          )
          const cls = 'grid grid-cols-[120px_1fr_auto] items-center gap-2 rounded px-1 text-left text-[13px]'
          return o.user_id
            ? <button key={o.user_id} type="button" onClick={() => onPick(o.user_id as string)} className={cn(TAP_MD, cls, 'hover:bg-gray-50')}>{body}</button>
            : <div key="__none" className={cn(TAP_MD, cls)}>{body}</div>
        })}
        {!unowned && <p className="text-xs text-gray-500">Every case has an owner from the moment it is filed; &quot;Unowned&quot; only appears when an admin clears one.</p>}
      </div>
    </ChartCard>
  )
}
