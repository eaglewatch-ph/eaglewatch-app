// Shared generic block (plan Task 11b Step 1 / amendments D13) — plain rows, no
// lib/ci-stats/* import, so UIR PR3 can adopt it too.
import { ChartCard } from './ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { defaultEmptyText } from './empty-text'

type Row = { region: string | null; pc: string | null; n: number; open?: number }

export function RegionPcBars({ id, rows, unit, unlinkedSites, emptyText, onPickPc, onViewAll, showTable, onToggleTable }: { id: string; rows: Row[]; unit: string; unlinkedSites: number; emptyText?: string; onPickPc?: (pc: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const linked = rows.filter((r) => r.pc)
  const unlinked = rows.filter((r) => !r.pc).reduce((s, r) => s + r.n, 0)
  const regions = Array.from(new Set(linked.map((r) => r.region ?? '—')))
    .map((rg) => ({ region: rg, n: linked.filter((r) => (r.region ?? '—') === rg).reduce((s, r) => s + r.n, 0) }))
    .sort((a, b) => b.n - a.n)
  const pcs = [...linked].sort((a, b) => b.n - a.n)
  const max = Math.max(1, ...pcs.map((p) => p.n), unlinked)
  const table = { columns: ['Region', 'PC', unit, 'Open'], rows: rows.map((r) => [r.region ?? 'No store record', r.pc ?? '—', r.n, r.open ?? 0]) }
  return (
    <ChartCard id={id} title="McDonald’s region and PC" tag="client" hint={<span>from the ROG store directory</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText={emptyText ?? defaultEmptyText(unit)}
      summary={`${regions[0]?.region ?? '—'} leads; ${unlinked} ${unit} at sites with no store record.`}>
      <div className="grid gap-3 md:grid-cols-[180px_1fr]">
        <div className="grid gap-1 text-[13px]">{regions.map((r) => <div key={r.region} className="flex justify-between"><span>{r.region}</span><b className="tabular-nums">{r.n}</b></div>)}</div>
        {/* No role="img" here. It would present the whole list as one atomic image and
            swallow each PC button's name and role. Each button already reads its PC name
            and count as visible text, so nothing needs a new aria-label. */}
        <div className="grid gap-1">
          {pcs.map((p) => (
            <button key={p.pc!} type="button" onClick={() => onPickPc?.(p.pc!)} className={`${TAP_MD} grid grid-cols-[110px_1fr_40px] items-center gap-2 rounded px-1 text-left text-[13px] hover:bg-gray-50`}>
              <span className="truncate">{p.pc}</span>
              <span className="h-4 rounded bg-gray-100"><span className="block h-full rounded bg-blue-600" style={{ width: `${(p.n / max) * 100}%` }} /></span>
              <b className="text-right tabular-nums">{p.n}</b>
            </button>
          ))}
          <div className="grid grid-cols-[110px_1fr_40px] items-center gap-2 px-1 text-[13px] text-gray-600">
            <span>No store record</span>
            <span className="h-4 rounded bg-gray-100"><span className="block h-full rounded bg-gray-400" style={{ width: `${(unlinked / max) * 100}%` }} /></span>
            <b className="text-right tabular-nums">{unlinked}</b>
          </div>
          <p className="text-xs text-gray-500">{unlinkedSites} sites with an incident have no row in the store directory, so their region and PC are unknown. Listed under Data quality.</p>
        </div>
      </div>
    </ChartCard>
  )
}
