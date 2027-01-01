'use client'

import { Download } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { toCsv } from '@/lib/csv'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'
import type { TerritoryClientConfig } from '@/lib/sa-territories/clients'
import { buildStatsCsv, type StatsCsvRow } from '@/lib/sa-territories/export'
import { drawTerritoryPng, PNG_HEIGHT, PNG_NOTE, PNG_WIDTH, pngFileName, type PngLegendEntry } from '@/lib/sa-territories/png'
import type { TerritoryStats } from '@/lib/sa-territories/stats'
import { storeSaText, type SaGroup, type TerritoryListStore } from '@/lib/sa-territories/store-list'
import { MCDO_STORE_CSV_COLUMNS, psStoreCsvColumns, STORES_CSV_FILENAMES } from '@/lib/sa-territories/stores-csv'
import type { TerritoryRollup } from '@/lib/sa-territories/types'
import type { TerritoryMapModel } from '@/lib/sa-territories/view'
import type { StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { download } from '@/lib/share-or-download'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { rollupState } from './figures'

/** Stores CSV, SA totals CSV, map PNG and PDF of what the filters show. */
export default function ExportMenu({
  client,
  inProposed,
  rollup,
  stores,
  saNames,
  stats,
  groups,
  exportName,
  query,
  png,
}: {
  client: TerritoryClientConfig
  inProposed: boolean
  rollup: TerritoryRollup | null
  /** The filtered list. */
  stores: readonly TerritoryListStore[]
  /** Employee id -> SA name, as the list names them. */
  saNames: ReadonlyMap<string, string>
  /** Stats and groups of that same list; only SAs with a store. */
  stats: TerritoryStats
  groups: readonly SaGroup[]
  /** CSV / PNG file name, without extension. */
  exportName: string
  /** The filters as a query string, for the PDF. */
  query: string
  /** What the PNG draws: the map as shown (model + legend) and the server's PHT date for the file name. */
  png: { model: TerritoryMapModel; legend: readonly PngLegendEntry[]; title: string; today: string }
}) {
  const [pngError, setPngError] = useState<string | null>(null)
  const ready = rollup?.ok ? rollup : null
  // Stores CSV and PDF carry the real assignments, hours and guards. Both are off when the roll-up lacks a listed store,
  // so neither file leaves one out.
  const complete = ready !== null && stores.every((s) => s.roll !== null)
  const reason = inProposed
    ? 'Switch to Current to export'
    : complete
      ? null
      : rollupState(rollup) === 'loading'
        ? 'Stores CSV and PDF are available once hours and guards load'
        : 'Stores CSV and PDF are off: hours and guards could not load'
  const pdfHref = `${client.territoriesHref.replace(/\/territories$/, '')}/store-shifts/pdf?view=territories${query ? `&${query}` : ''}`

  const exportStores = () => {
    if (!ready) return
    const columns = client.key === 'mcdo' ? MCDO_STORE_CSV_COLUMNS : psStoreCsvColumns(ready.phonesUnavailable)
    // The SA column says what the screen says, not every supervisor the roll-up lists.
    const rows = stores
      .flatMap((s) => (s.roll ? [{ ...s.roll, saRefs: [{ name: storeSaText(s, saNames), employeeId: null }] }] : []))
      .sort((a, b) => a.name.localeCompare(b.name))
    const csv = toCsv<StoreRollup>(columns, rows)
    download(new Blob([csv], { type: 'text/csv;charset=utf-8;' }), STORES_CSV_FILENAMES[client.key])
  }
  const exportTotals = () => {
    const csv = buildStatsCsv(stats, ready ? { client, groups } : undefined)
    const columns: ColumnDef<StatsCsvRow>[] = csv.columns.map((c) => ({ label: c, field: (r) => r[c] }))
    downloadCSV(`${exportName}.csv`, csv.rows, columns)
  }
  const exportPng = () => {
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

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size="sm" className={cn(TAP_MD)}>
            <Download aria-hidden="true" /> Export
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-w-64">
          <DropdownMenuItem disabled={reason !== null} onSelect={exportStores}>
            Stores CSV
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={exportTotals}>SA totals CSV</DropdownMenuItem>
          <DropdownMenuItem onSelect={exportPng} title={PNG_NOTE}>
            Map PNG
          </DropdownMenuItem>
          {reason === null ? (
            <DropdownMenuItem asChild>
              <a href={pdfHref} target="_blank" rel="noopener">
                PDF
              </a>
            </DropdownMenuItem>
          ) : (
            <>
              <DropdownMenuItem disabled>PDF</DropdownMenuItem>
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{reason}</DropdownMenuLabel>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {pngError ? (
        <p role="alert" className="text-xs text-danger-fg" data-testid="png-error">
          {pngError}
        </p>
      ) : null}
    </>
  )
}
