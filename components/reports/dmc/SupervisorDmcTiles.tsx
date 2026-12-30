'use client'

// The supervisors portal DMC's count tiles, which are also its filters: one click applies, a second click clears.
import { TAP_MD } from '@/lib/ui/tap-target'
import { formatTotal } from '@/lib/dmc/supervisor-view'

type Counts = {
  totalGuards: number
  totalConfirmed: number
  unconfirmedCount: number
  needsAttentionCount: number
  totalExtensions: number
  editedCount: number
}

export default function SupervisorDmcTiles({ stats, active, onSelect }: {
  stats: Counts
  /** The applied status filter ('' = all guards). */
  active: string
  onSelect: (filter: string) => void
}) {
  // `filter` null = a count with no filter of its own.
  const tiles: { filter: string | null; label: string; value: number }[] = [
    { filter: '', label: 'Guards', value: stats.totalGuards },
    { filter: null, label: 'Confirmed', value: stats.totalConfirmed },
    { filter: 'unconfirmed', label: 'Unconfirmed', value: stats.unconfirmedCount },
    { filter: 'flagged', label: 'Needs attention', value: stats.needsAttentionCount },
    { filter: 'extension', label: 'Extensions', value: stats.totalExtensions },
    { filter: 'edited', label: 'Edited', value: stats.editedCount },
  ]
  const toggle = (filter: string) => onSelect(active === filter ? '' : filter)
  const tone = (pressed: boolean) => (pressed ? 'border-primary bg-primary text-primary-foreground' : 'bg-card text-foreground')
  const face = (value: number, label: string) => (
    <>
      <span className="block text-2xl font-bold tabular-nums">{formatTotal(value)}</span>
      <span className="block text-xs font-medium">{label}</span>
    </>
  )
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
        {tiles.map(({ filter, label, value }) =>
          filter === null ? (
            <div key={label} className="rounded-lg border border-dashed px-4 py-2 text-muted-foreground">{face(value, label)}</div>
          ) : (
            <button
              key={label}
              type="button"
              aria-pressed={active === filter}
              onClick={() => toggle(filter)}
              className={`${TAP_MD} rounded-lg border px-4 py-2 text-left ${tone(active === filter)} ${active === filter ? '' : 'hover:bg-muted'}`}
            >
              {face(value, label)}
            </button>
          ),
        )}
      </div>
      <button
        type="button"
        aria-pressed={active === 'day_off'}
        onClick={() => toggle('day_off')}
        className={`${TAP_MD} rounded-full border px-3 py-1 text-xs ${tone(active === 'day_off')}`}
      >
        Day-off
      </button>
    </div>
  )
}
