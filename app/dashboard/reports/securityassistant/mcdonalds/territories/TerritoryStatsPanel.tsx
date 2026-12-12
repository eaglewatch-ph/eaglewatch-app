'use client'

import { useMemo, useState } from 'react'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'
import { TBD_COLOR, UNASSIGNED_COLOR } from '@/lib/sa-territories/palette'
import { buildStatsCsv, regionLabel, type StatsCsvRow } from '@/lib/sa-territories/export'
import type { NumberDelta, SaStatsDeltaRow, TerritoryStatsDelta } from '@/lib/sa-territories/proposals'
import type { SaStatsRow, TerritoryStats } from '@/lib/sa-territories/stats'
import { cn } from '@/lib/utils'
import { drawTerritoryPng, PNG_HEIGHT, PNG_NOTE, PNG_WIDTH, pngFileName, type PngLegendEntry } from '@/lib/sa-territories/png'
import type { TerritoryMapModel } from '@/lib/sa-territories/view'
import { download } from '@/lib/share-or-download'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import NotInAppNote from './NotInAppNote'

const NO_KM = '—'
const km = (v: number | null): string => (v === null ? NO_KM : `${v.toFixed(1)} km`)

const signed = (n: number, digits = 0): string => (n > 0 ? `+${n.toFixed(digits)}` : n.toFixed(digits))
/** "now -> proposed (+n)" for a store count. */
const countText = (c: { current: number; proposed: number; delta: number }): string =>
  c.delta === 0 ? String(c.proposed) : `${c.current} → ${c.proposed} (${signed(c.delta)})`
/** The proposed km, with the change when both sides are known and it moved. */
function kmText(d: NumberDelta): string {
  if (d.proposed === null) return NO_KM
  if (d.delta === null || Math.abs(d.delta) < 0.05) return km(d.proposed)
  return `${km(d.proposed)} (${signed(d.delta, 1)})`
}

interface DisplayRow {
  key: string
  name: string
  assignee: SaStatsRow['assignee']
  byRegion: Record<string, number>
  delta: SaStatsDeltaRow | null
  row: SaStatsRow | null
}

function regionBreakdown(byRegion: Record<string, number>): string {
  const parts = Object.entries(byRegion)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${regionLabel(k)} ${n}`)
  return parts.length > 0 ? parts.join(' · ') : NO_KM
}

export default function TerritoryStatsPanel({
  stats,
  palette,
  focusKey,
  onFocus,
  exportName,
  delta = null,
  canCreateEmployee = false,
  png,
}: {
  stats: TerritoryStats
  palette: ReadonlyMap<string, string>
  focusKey: string | null
  /** Called with a row's key to focus it on the map, or null to clear the focus. */
  onFocus: (key: string | null) => void
  /** CSV file name, without extension. */
  exportName: string
  /** Proposed mode: current-vs-proposed figures; `stats` is then the PROPOSED stats. */
  delta?: TerritoryStatsDelta | null
  /** The viewer may open the employee-create form: a TBD row's hint then links to it. */
  canCreateEmployee?: boolean
  /** What "Export PNG" draws: the map as shown (model + legend) and the server's PHT date for the file name. Absent = no button. */
  png?: { model: TerritoryMapModel; legend: readonly PngLegendEntry[]; title: string; today: string }
}) {
  const csv = useMemo(() => buildStatsCsv(stats), [stats])
  const exportCsv = () => {
    const columns: ColumnDef<StatsCsvRow>[] = csv.columns.map((c) => ({ label: c, field: (r) => r[c] }))
    downloadCSV(`${exportName}.csv`, csv.rows, columns)
  }
  const [pngError, setPngError] = useState<string | null>(null)
  const exportPng = () => {
    if (!png) return
    setPngError(null)
    try {
      const canvas = document.createElement('canvas')
      canvas.width = PNG_WIDTH
      canvas.height = PNG_HEIGHT
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('no 2d context')
      drawTerritoryPng(ctx, png.model, { title: png.title, legend: png.legend })
      canvas.toBlob((blob) => {
        if (!blob) setPngError('Could not create the picture. Try again.')
        else download(blob, pngFileName(exportName, png.today).replace(/[/\\?%*:|"<>]/g, '-'))
      }, 'image/png')
    } catch {
      // signed-out-ok: client-side canvas drawing, no server action is called in this try
      setPngError('Could not create the picture. Try again.')
    }
  }
  const colorOf = (r: { assignee: SaStatsRow['assignee'] }): string =>
    r.assignee.kind === 'sa' ? (palette.get(r.assignee.employeeId) ?? UNASSIGNED_COLOR) : TBD_COLOR

  // Proposed mode lists every SA who covers stores before OR after the moves (one who loses everything still shows).
  const rows = useMemo<DisplayRow[]>(() => {
    const byKey = new Map(stats.rows.map((r) => [r.key, r]))
    if (!delta) return stats.rows.map((r) => ({ key: r.key, name: r.name, assignee: r.assignee, byRegion: r.byRegion, delta: null, row: r }))
    return delta.rows
      .filter((d) => d.storeCount.current > 0 || d.storeCount.proposed > 0)
      .map((d) => ({ key: d.key, name: d.name, assignee: d.assignee, byRegion: byKey.get(d.key)?.byRegion ?? {}, delta: d, row: byKey.get(d.key) ?? null }))
  }, [stats, delta])

  return (
    <section aria-label="Territory statistics" data-testid="territory-stats">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-gray-900">{delta ? 'Stores per SA: today vs proposed' : 'Stores per SA'}</h2>
        <button
          type="button"
          onClick={exportCsv}
          className={cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm text-gray-800 hover:bg-gray-50')}
        >
          Export CSV
        </button>
        {png ? (
          <button
            type="button"
            onClick={exportPng}
            title={PNG_NOTE}
            className={cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm text-gray-800 hover:bg-gray-50')}
          >
            Export PNG
          </button>
        ) : null}
      </div>
      {pngError ? (
        <p role="alert" className="mt-1 text-xs text-red-700" data-testid="png-error">
          {pngError}
        </p>
      ) : null}
      <p className="mt-1 text-xs text-gray-500">
        Distances are straight-line from each SA&apos;s home pin. Shown as {NO_KM} when the home is not visible to you
        or unknown. The CSV holds counts only, no locations.
      </p>
      <div className="mt-2 overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-gray-500">
              <th scope="col" className="py-2 pr-4 font-medium">SA</th>
              <th scope="col" className="py-2 pr-4 font-medium">Stores</th>
              <th scope="col" className="py-2 pr-4 font-medium">By region</th>
              <th scope="col" className="py-2 pr-4 font-medium">Average from home</th>
              <th scope="col" className="py-2 font-medium">Farthest from home</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const focused = focusKey === r.key
              return (
                <tr
                  key={r.key}
                  data-testid="stats-row"
                  data-sa-key={r.key}
                  data-changed={r.delta ? String(r.delta.changed) : undefined}
                  className={cn('border-b border-gray-100', focused && 'bg-blue-50', !focused && r.delta?.changed && 'bg-amber-50')}
                >
                  <td className="py-1 pr-4 text-gray-900">
                    <button
                      type="button"
                      aria-pressed={focused}
                      onClick={() => onFocus(focused ? null : r.key)}
                      className={cn(TAP_ALWAYS, 'flex items-center gap-2 rounded text-left hover:underline')}
                    >
                      <span aria-hidden="true" className="inline-block h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: colorOf(r) }} />
                      {r.name}
                    </button>
                    {r.assignee.kind === 'label' ? (
                      <p className="pl-5" data-testid="stats-create-employee">
                        <NotInAppNote canCreate={canCreateEmployee} />
                      </p>
                    ) : null}
                  </td>
                  <td className="py-1 pr-4 tabular-nums">{r.delta ? countText(r.delta.storeCount) : r.row?.storeCount}</td>
                  <td className="py-1 pr-4 text-gray-600">{regionBreakdown(r.byRegion)}</td>
                  <td className="py-1 pr-4 tabular-nums" data-testid="avg-km">{r.delta ? kmText(r.delta.avgKm) : r.row?.kmKnown ? km(r.row.avgKm) : NO_KM}</td>
                  <td className="py-1 tabular-nums" data-testid="max-km">{r.delta ? kmText(r.delta.maxKm) : r.row?.kmKnown ? km(r.row.maxKm) : NO_KM}</td>
                </tr>
              )
            })}
            <tr className="border-b border-gray-100 text-gray-700" data-testid="unassigned-row">
              <td className="py-2 pr-4">Unassigned</td>
              <td className="py-2 pr-4 tabular-nums">{delta ? countText(delta.unassigned) : stats.unassigned.storeCount}</td>
              <td className="py-2 pr-4 text-gray-600">{regionBreakdown(stats.unassigned.byRegion)}</td>
              <td className="py-2 pr-4">{NO_KM}</td>
              <td className="py-2">{NO_KM}</td>
            </tr>
            <tr className="font-medium text-gray-900" data-testid="total-row">
              <td className="py-2 pr-4">Total</td>
              <td className="py-2 pr-4 tabular-nums">{delta ? countText(delta.total) : stats.total.storeCount}</td>
              <td className="py-2 pr-4 text-gray-600">{regionBreakdown(stats.total.byRegion)}</td>
              <td className="py-2 pr-4" />
              <td className="py-2" />
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  )
}
