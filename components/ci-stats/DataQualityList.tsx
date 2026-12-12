// Two corrections against the plan's own block, verified against real routes
// and amendments D3 (see PR report):
//  1. `mcdo-stores` and the CI Email Coverage anomaly hrefs pointed at routes
//     that do not exist on main — fixed to the real pages (grepped below).
//  2. The "gaps" count is derived from a `zero` flag computed off the raw
//     dq numbers, not by regex-testing the already-formatted `value` string —
//     the plan's `/^0( · 0)*$/` regex silently miscounts any row whose zero
//     value carries a word suffix (e.g. "0 SAs" never matches `^0$`).
//  3. D3: delivery is internal/admin-only (spec §6) — the no_delivery_record ·
//     bounced_failed row is gated on `isAdmin`, matching DeliveryStatus.tsx's
//     own self-gate, and dropped from the gaps count for a non-admin.
import Link from 'next/link'
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { CiViewerDataQuality } from '@/lib/ci-stats/viewer-projection'

type Row = { label: string; value: string; href?: string; view?: string; zero: boolean }
const INC = '/dashboard/reports/securityassistant/critical-incident'
// Real routes (grepped on main): no `/dashboard/admin/clients/mcdo-stores` page
// exists — McDonald's store/region/PC data is managed on the SA-portal stores
// page, which has no `?unlinked=` filter. No `/dashboard/admin/anomalies/
// ci-email-coverage` page exists either — the real page is under `reports/`.
const MCDO_STORES_HREF = '/dashboard/reports/securityassistant/mcdonalds/stores'
const CI_EMAIL_COVERAGE_HREF = '/dashboard/admin/reports/ci-email-coverage'

// `dq` is the PROJECTED data_quality: the two delivery counters below are absent
// for a non-admin, not zeroed (lib/ci-stats/viewer-projection.ts), so the
// `isAdmin` branch and the data agree by construction. The `?? 0` is only for the
// admin path's type — if it ever renders "0 · 0" for an admin, the projection
// dropped something it should not have.
export function dataQualityRows(dq: CiViewerDataQuality, noSiteExcluded: number, isAdmin: boolean, onView: (v: string) => string): Row[] {
  const noSiteValue = dq.no_site || noSiteExcluded
  const rows: Row[] = [
    { label: "McDonald's sites with no store-directory link (no region / PC)", value: `${dq.unlinked_mcdo_sites.sites} sites · ${dq.unlinked_mcdo_sites.n} CIs`, href: MCDO_STORES_HREF, zero: dq.unlinked_mcdo_sites.sites === 0 },
    { label: noSiteExcluded ? `No site on the incident (${noSiteExcluded} excluded from this client view — shown under All clients)` : 'No site on the incident', value: String(noSiteValue), href: `${INC}?det=none`, zero: noSiteValue === 0 },
    { label: 'Time spent missing · zero or one minute', value: `${dq.time_missing} · ${dq.time_suspicious}`, view: 'effort', zero: dq.time_missing === 0 && dq.time_suspicious === 0 },
    { label: 'Filed more than 24 h after the incident', value: String(dq.filed_over_24h), view: 'filing', zero: dq.filed_over_24h === 0 },
    { label: 'Incident time later than the filing time', value: String(dq.incident_after_filing), href: INC, zero: dq.incident_after_filing === 0 },
    { label: 'No photos · no video · no GPS', value: `${dq.no_photos} · ${dq.no_video} · ${dq.no_gps}`, href: onView('gauges'), zero: dq.no_photos === 0 && dq.no_video === 0 && dq.no_gps === 0 },
    { label: 'CCTV given to police with no request form on file', value: String(dq.given_no_form), view: 'cctv', zero: dq.given_no_form === 0 },
    { label: 'CCTV step dates unknown (requests before dates were tracked)', value: String(dq.cctv_dates_unknown), view: 'cctv_out', zero: dq.cctv_dates_unknown === 0 },
    { label: 'Open past 30 days', value: String(dq.open_over_30d), view: 'board', zero: dq.open_over_30d === 0 },
    ...(isAdmin ? [{ label: 'Emailed with no delivery record · bounced or failed', value: `${dq.no_delivery_record ?? 0} · ${dq.bounced_failed ?? 0}`, view: 'delivery', zero: (dq.no_delivery_record ?? 0) === 0 && (dq.bounced_failed ?? 0) === 0 }] : []),
    { label: 'Agency response at the minimum for one SA’s whole caseload', value: `${dq.low_agency_sas} SA${dq.low_agency_sas === 1 ? '' : 's'}`, view: 'calibration', zero: dq.low_agency_sas === 0 },
    { label: 'Sites with no client email recipient on file', value: String(dq.sites_without_recipient), href: CI_EMAIL_COVERAGE_HREF, zero: dq.sites_without_recipient === 0 },
  ]
  return rows
}

export function DataQualityList({ dq, noSiteExcluded, isAdmin, statsHref, onOpenView, showTable, onToggleTable }: { dq: CiViewerDataQuality; noSiteExcluded: number; isAdmin: boolean; statsHref: string; onOpenView: (card: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const all = dataQualityRows(dq, noSiteExcluded, isAdmin, (v) => `${statsHref}&view=${v}`)
  // Only the checks with something outstanding. On a clean period this card drew
  // eleven rows of "0" and called them gaps; its uir-stats sibling has filtered
  // them out since it shipped ("rather than shown as a row of noughts") and says
  // so in one line instead. The twin is filtered with it — a table twin is the
  // same content by another route, not a second, longer report.
  const rows = all.filter((r) => !r.zero)
  const gaps = rows.length
  const table = { columns: ['Gap', 'Count'], rows: rows.map((r) => [r.label, r.value]) }
  return (
    <ChartCard id="dq" title="Gaps in this view" tag="internal"
      hint={<span>{gaps ? `${gaps} of ${all.length} checks have something outstanding · each links to the rows to fix` : `all ${all.length} checks pass`}</span>}
      table={table} showTable={showTable} onToggleTable={onToggleTable}
      summary={gaps === 0
        ? `Every one of the ${all.length} completeness checks passes for the incidents in this view.`
        : `${gaps} of ${all.length} completeness checks have something outstanding in this view.`}>
      {gaps === 0 && <p className="py-6 text-center text-sm text-gray-600">Nothing to fix in this view — every check passes.</p>}
      <ul className="divide-y divide-gray-100 text-sm">
        {rows.map((r) => (
          <li key={r.label} className="flex items-center justify-between gap-3 py-1.5">
            <span className="text-gray-700">{r.label}</span>
            {r.view ? <button type="button" onClick={() => onOpenView(r.view!)} className={cn(TAP_MD, 'shrink-0 font-semibold tabular-nums text-blue-700 hover:underline')}>{r.value}</button>
              : r.href ? <Link href={r.href} className={cn(TAP_MD, 'inline-flex shrink-0 items-center font-semibold tabular-nums text-blue-700 hover:underline')}>{r.value}</Link>
              : <b className="tabular-nums">{r.value}</b>}
          </li>
        ))}
      </ul>
    </ChartCard>
  )
}
