import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'

// Exported so the section headline (CiStatsDashboard) and this card's own summary
// derive the same count instead of two hardcoded numbers drifting apart — item 3
// below IS the incident register, so a separate "+ register" used to double-count it.
export const PAGES = [
  ['Cover: client logo, period, prepared by, contacts from the store directory', '1 page'],
  ['Summary and notable changes', '1 page'],
  ['Incident register: one line per incident — ref, date, site, type, code, criticality, CCTV, resolved', '1–3 pages'],
  ['Volume, types and criticality', '1–2 pages'],
  ['Ratings: the three scales, serious-without-response, guard-controllable by type', '1 page'],
  ['Police CCTV funnel and hand-overs', '1 page'],
  ['Resolution: time to resolve, new vs resolved, by criticality', '1 page'],
  ['Where: area and city, region and PC, sites, repeat sites', '1–2 pages'],
  ['When and report quality', '1 page'],
  ['Appendix: one page per site with an incident, capped at 30', '1 page per site'],
  ['Method note: what a critical incident is, the codes, the ratings, the targets, data as-of stamp', '1 page'],
] as const

export function ReportContents({ exportHref, isAdmin, showTable, onToggleTable }: { exportHref: (f: 'json' | 'csv' | 'md') => string; isAdmin: boolean; showTable: boolean; onToggleTable: (id: string) => void }) {
  const table = { columns: ['Page', 'Length'], rows: PAGES.map(([p, l]) => [p, l]) }
  return (
    <ChartCard id="report" title="Pages in the PDF" tag="client" hint={<span>A4 portrait · same numbers as this page</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} summary={`${PAGES.length} pages, including the incident register.`}>
      <div className="grid gap-3">
        <ol className="grid gap-1 text-sm text-gray-800">{PAGES.map(([p, l], i) => <li key={i} className="flex justify-between gap-3"><span>{i + 1}. {p}</span><span className="whitespace-nowrap text-xs text-gray-500">{l}</span></li>)}</ol>
        <div className="rounded-md border border-dashed border-gray-300 p-3 text-sm text-gray-700">
          <p><b>Download now</b> · the PDF for the current filters arrives in the next release (client report). Until then the data behind it is here: <a href={exportHref('json')} className={`${TAP_MD} inline-flex items-center text-blue-700 hover:underline`}>summary.json</a> · <a href={exportHref('csv')} className={`${TAP_MD} inline-flex items-center text-blue-700 hover:underline`}>incidents.csv</a> · <a href={exportHref('md')} className={`${TAP_MD} inline-flex items-center text-blue-700 hover:underline`}>summary.md</a></p>
          <p className="mt-1 text-xs text-gray-500">Monthly schedule (prepare → approve → send, on the 2nd) and the prepared-runs list ship with the client report. {isAdmin ? 'Share links: the per-incident public links are on the Share Links page.' : ''} The internal sections never appear in a client PDF.</p>
        </div>
      </div>
    </ChartCard>
  )
}
