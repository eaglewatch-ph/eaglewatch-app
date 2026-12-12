// Serious-without-response: criticality (y) × agency response (x). CSS-drawn
// scatter; a dot is an incident and opens it. Top-left quadrant = criticality ≥ 7
// and agency response ≤ 3 (spec §5). One dot per INCIDENT (crit × agency), not
// per site — do not reuse components/uir-stats/charts/Quadrant, which plots one
// dot per site on a different axis pair (see plan amendments D12a).
//
// Tap targets: the dots are 12px by design. The tap-navigable equivalent is the
// md:hidden list of danger-quadrant incidents rendered under the plot, whose rows
// are TAP_MD links — NOT ChartCard's table twin, which renders every cell as plain
// text (ChartCard.tsx) and cannot be opened. Same split as CctvOutstanding. Keep
// the in-place tap-ok marker SHORT: the guard only looks back 4 lines for it.
import Link from 'next/link'
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { RISK_BAND_HEX } from '@/types/reports'
import type { CiStatsResult } from '@/lib/ci-stats/types'
const BASE = '/dashboard/reports/securityassistant/critical-incident'
export function Quadrant({ points, onViewAll, showTable, onToggleTable }: { points: CiStatsResult['quadrant']; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const bad = points.filter((p) => p.crit >= 7 && p.agency <= 3)
  // Risk is dot COLOUR only in the plot — every other reader (table twin, aria-label,
  // mobile list, dot title) must carry the same fact as text: `Code ${risk}`, the same
  // phrasing CiDetailPanel's cardList already uses for this field.
  const table = { columns: ['Ref', 'Criticality', 'Agency response', 'Risk', 'Type', 'Site'], rows: [...points].sort((a, b) => b.crit - a.crit || a.agency - b.agency).map((p) => [p.ref, p.crit, p.agency, `Code ${p.risk}`, p.type, p.site]) }
  return (
    <ChartCard id="quadrant" title="Serious without response" tag="client" hint={<span>{bad.length} of {points.length} · criticality ≥ 7 and agency response ≤ 3</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={points.length ? 'ready' : 'empty'} emptyText="No incidents carry both ratings in this view."
      summary={`${bad.length} serious incidents had agency response 3 or lower.`}>
      {/* No role="img" here. It would present the whole plot as one atomic image and
          swallow every dot's name and role. Each dot's only accessible text was its
          `title` (not an accessible name), so each Link now carries its own aria-label
          naming the incident, its criticality and its agency rating. */}
      <div className="relative h-56 rounded border border-gray-200 bg-[linear-gradient(to_right,transparent_29.5%,#e5e7eb_29.5%,#e5e7eb_30.5%,transparent_30.5%),linear-gradient(to_bottom,transparent_39.5%,#e5e7eb_39.5%,#e5e7eb_40.5%,transparent_40.5%)]">
        <span className="absolute left-1 top-1 rounded bg-rose-50 px-1 text-[10px] font-semibold text-rose-800">serious · no response</span>
        {points.map((p) => (
          /* tap-ok: a precise mark at its (agency, criticality) coordinate; a
             44px box would overlap neighbours. The md:hidden list below is the
             tap-navigable equivalent — see the header note. */
          <Link key={p.id} href={`${BASE}/${p.id}`} title={`${p.ref ?? ''} · crit ${p.crit} · agency ${p.agency} · Code ${p.risk} · ${p.type ?? ''}`}
            aria-label={`${p.ref ?? 'Incident'}: criticality ${p.crit}, agency response ${p.agency}, Code ${p.risk}`}
            className="absolute -ml-1.5 -mt-1.5 h-3 w-3 rounded-full ring-1 ring-white hover:scale-150"
            style={{ left: `${((p.agency - 1) / 9) * 96 + 2}%`, top: `${(1 - (p.crit - 1) / 9) * 92 + 4}%`, background: RISK_BAND_HEX[p.risk] }} />
        ))}
        <span className="absolute bottom-1 left-1 text-[10px] text-gray-500">agency response 1 →</span>
        <span className="absolute bottom-1 right-1 text-[10px] text-gray-500">10</span>
        <span className="absolute left-1 top-1/2 -rotate-90 text-[10px] text-gray-500">criticality</span>
      </div>
      {/* A 12px dot is not tappable. On a phone the danger quadrant is the whole
          point of this card, so list those incidents as real TAP_MD links; the
          plot stays visible above as the at-a-glance shape. */}
      {bad.length > 0 && (
        <ul className="mt-2 grid gap-1 md:hidden">
          {[...bad].sort((a, b) => b.crit - a.crit || a.agency - b.agency).map((p) => (
            <li key={p.id}>
              <Link href={`${BASE}/${p.id}`} className={cn(TAP_MD, 'flex items-center justify-between gap-2 rounded border border-gray-200 px-2 text-xs hover:border-blue-300')}>
                <span className="truncate"><b className="font-mono">{p.ref ?? '—'}</b> <span className="text-gray-500">{p.site ?? 'No site'}</span></span>
                <span className="flex-none tabular-nums text-gray-600">crit {p.crit} · agency {p.agency} · Code {p.risk}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </ChartCard>
  )
}
