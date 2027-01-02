// The printed SA workload table: every SA, most stores first (buildSaWorkload's order). On screen the SA list lives on
// Territories, so this renders on paper only.
import type { SaWorkload, SaWorkloadSortKey } from '@/lib/store-shifts/sa-workload'

const fmt = (n: number) => n.toLocaleString('en-PH', { maximumFractionDigits: 2 })

export function SaWorkloadTable({ rows, manHours, showNight }: { rows: SaWorkload[]; manHours: 'sched' | 'auth'; showNight: boolean }) {
  const mhKey = manHours === 'sched' ? 'schedManHours' : 'authManHours'
  const cols: { key: SaWorkloadSortKey; label: string; hide?: boolean }[] = [
    { key: 'sa', label: 'SA' },
    { key: 'stores', label: 'Stores' },
    { key: 'dayShifts', label: 'Day' },
    { key: 'nightShifts', label: 'Night', hide: !showNight },
    { key: mhKey, label: manHours === 'sched' ? 'Sched. man-hrs/day' : 'Auth. man-hrs/day' },
    { key: 'relievers', label: 'Relievers' },
    { key: 'vacancies', label: 'Vacancies' },
    { key: 'dqCount', label: 'DQ' },
  ]
  const visible = cols.filter((c) => !c.hide)
  if (rows.length === 0) return null
  return (
    <section className="store-print hidden text-black print:block [print-color-adjust:exact]">
      <h2 className="mb-1 text-xs font-bold">SA workload</h2>
      <table className="w-full border-collapse text-[8.5px] leading-snug">{/* ewds-ok: print sheet */}
        <thead className="table-header-group">
          <tr>
            {visible.map((c) => (
              <th key={c.key} scope="col" className={`border border-black bg-muted px-1 py-0.5 ${c.key === 'sa' ? 'text-left' : 'text-right'}`}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((w) => (
            <tr key={w.sa ?? 'none'} className="break-inside-avoid">
              {visible.map((c) => (
                <td key={c.key} className={`border border-black px-1 py-0.5 tabular-nums ${c.key === 'sa' ? 'text-left font-semibold' : 'text-right'}`}>
                  {c.key === 'sa' ? (w.sa ?? 'No SA assigned') : fmt(w[c.key])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}
