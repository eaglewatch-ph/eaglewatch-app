import type { HeadcountView } from '@/lib/master-sheet/headcount'
import { STAND_IN_LABEL } from '@/lib/master-sheet/stand-in'
import { cn } from '@/lib/utils'
import { MsChip } from './MsChip'

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

/** "Headcount matches" / "Headcount differs" (nothing when there is nothing to compare). */
export function HeadcountChip({ view }: { view: HeadcountView | null | undefined }) {
  if (!view) return null
  return view.verdict === 'match' ? <MsChip tone="success">Headcount matches</MsChip> : <MsChip tone="danger">Headcount differs</MsChip>
}

/**
 * The authorized headcount of the sheet row against the app (the daily check's own figure and comparison, computed on the server): the differing cells,
 * the main-alone verdict when subs are pooled, the hint, and the full 7 x 2 grid (sheet | app).
 */
export function HeadcountDetails({ view }: { view: HeadcountView | null | undefined }) {
  if (!view) return null
  const ok = view.verdict === 'match'
  const cell = (field: string) => view.grid.find((g) => g.field === field)
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {view.subNames.length > 0 && <span className="text-foreground/80">Main + {view.subNames.join(', ')}:</span>}
        {view.siteCount > 1 && <span className="text-muted-foreground">total of {view.siteCount} sites</span>}
        {view.standIn && <span className="text-muted-foreground">({STAND_IN_LABEL})</span>}
      </div>
      {!ok && <p className="text-red-800">{view.differing.map((x) => `${x.field}: sheet ${x.sheet}, app ${x.app}`).join(' · ')}</p>}
      {view.alone && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-foreground/80">Main alone:</span>
          <MsChip tone={view.alone.verdict === 'match' ? 'success' : 'danger'}>{view.alone.verdict === 'match' ? 'Matches' : "Doesn't match"}</MsChip>
          {view.alone.verdict === 'mismatch' && <span className="text-red-800">{view.alone.differing.map((x) => `${x.field}: sheet ${x.sheet}, app ${x.app}`).join(' · ')}</span>}
        </div>
      )}
      {view.hint && <p className="text-amber-900">{view.hint}</p>}
      <div className="overflow-x-auto">
        <table className="text-center" aria-label="Headcount grid (sheet | app)">
          <thead><tr><th className="px-2" />{DAY_NAMES.map((n) => <th key={n} scope="col" className="px-2 font-medium text-muted-foreground">{n}</th>)}</tr></thead>
          <tbody>
            {(['DS', 'NS'] as const).map((s) => (
              <tr key={s}>
                <th scope="row" className="px-2 text-left font-medium text-muted-foreground">{s}</th>
                {DAY_NAMES.map((n) => {
                  const c = cell(`${n} ${s}`)
                  return <td key={n} className={cn('whitespace-nowrap px-2', c?.match === false && 'font-semibold text-red-800')}>{c ? `${c.sheet ?? '—'} | ${c.app}` : '—'}</td>
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
