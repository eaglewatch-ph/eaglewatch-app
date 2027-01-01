// The number tiles, which are also the filters. A tile is tinted only when its number is not zero.
import { cn } from '@/lib/utils'
import type { Viewing } from '../shift-coverage'
import type { BoardFilter } from './board-logic'

export type Tile = { filter: BoardFilter; label: string; count: number; tone: string }

export function boardTiles(counts: Record<BoardFilter, number>, viewing: Viewing, showUir: boolean, dayShiftDue: boolean): Tile[] {
  const now = viewing === 'today' ? ' now' : ''
  return [
    { filter: 'all', label: 'Stores', count: counts.all, tone: 'bg-info-bg text-info-fg' },
    { filter: 'needs', label: 'Needs action', count: counts.needs, tone: 'bg-todo-bg text-todo-fg' },
    { filter: 'full', label: `Full${now}`, count: counts.full, tone: 'bg-success-bg text-success-fg' },
    { filter: 'partial', label: `Partial${now}`, count: counts.partial, tone: 'bg-warning-bg text-warning-fg' },
    { filter: 'none', label: `No guard${now}`, count: counts.none, tone: 'bg-danger-bg text-danger-fg' },
    { filter: 'due', label: dayShiftDue ? 'Due' : 'Due tonight', count: counts.due, tone: 'bg-card text-foreground' },
    ...(showUir ? [{ filter: 'uir' as const, label: 'UIR short', count: counts.uir, tone: 'bg-warning-bg text-warning-fg' }] : []),
  ]
}

export function BoardTiles({ tiles, active, onSelect }: { tiles: Tile[]; active: BoardFilter; onSelect: (filter: BoardFilter) => void }) {
  return (
    <div role="group" aria-label="Filter stores" className="grid grid-cols-3 gap-2 md:grid-cols-4 lg:grid-cols-7">
      {tiles.map((t) => (
        <button key={t.filter} type="button" aria-pressed={active === t.filter}
          onClick={() => onSelect(active === t.filter ? 'all' : t.filter)}
          className={cn(
            'min-h-[44px] rounded-lg border px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            t.count > 0 ? t.tone : 'bg-card text-muted-foreground',
            active === t.filter && 'border-foreground ring-1 ring-foreground',
          )}>
          <span className="block text-2xl font-bold tabular-nums">{t.count}</span>
          <span className="block text-xs font-medium">{t.label}</span>
        </button>
      ))}
    </div>
  )
}
