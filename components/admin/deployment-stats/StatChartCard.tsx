'use client'
// components/admin/deployment-stats/StatChartCard.tsx
// The shared chrome around every Deployment Statistics chart: title, ONE coverage
// chip, CSV/PNG/table-toggle actions, and the empty state. `tableRows` is
// the single source of truth for both the CSV export and the table view, so
// the two can never drift.
//
// Import estimates (design 2026-10-30): a column may name an `estimatedKey`; its
// "<label> (of which estimated)" column — and "Awaiting import (days)" / "Days with data" —
// join the table AND the CSV only when some row actually has data there
// (expandTableColumns), so a chart without estimates exports exactly as before.
import { useRef, useState } from 'react'
import { toPng } from 'html-to-image'
import { Download, ImageDown, Table2 } from 'lucide-react'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'
import { expandTableColumns, type TableColumn } from '@/lib/deployment-stats/chart-view'
import { CoverageChip } from './CoverageChip'
import { CompactEmptyState, type CompactEmptyStateProps } from './CompactEmptyState'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import {
  Table, TableCaption, TableHeader, TableBody, TableRow, TableHead, TableCell,
} from '@/components/ui/table'

type TableRow = Record<string, string | number | null>

type StatChartCardProps = {
  title: string
  /** -> ONE CoverageChip: the worst quality across the keys, every caveat in its popover. */
  metricKeys: string[]
  /** One-line caption, muted, under the title. */
  description?: string
  /** Extra content rendered under the description, ALWAYS visible — in the
   *  chart view, the table view, and the empty state alike. Unlike
   *  `children` (which the empty state replaces), this stays put regardless
   *  of `isEmpty`/`showTable` — e.g. a "jump to the window with data" button
   *  next to a chart that's usually empty for the current range. */
  headerSlot?: React.ReactNode
  /** CSV/PNG basename, no extension. */
  filename: string
  /** Shared by CSV export + table view. First key must be 'day'. */
  tableRows: TableRow[]
  /** A column may name the row key holding its import-estimated part (`estimatedKey`):
   *  stackedTableColumns() does it for every dim. The "(of which estimated)" column shows only
   *  when some row has a number there. */
  tableColumns: TableColumn[]
  /** Row key holding the number of days in the bucket still awaiting an import
   *  (stackedTableRows() sets it). The "Awaiting import (days)" column shows only when
   *  some row has one. Default 'awaiting'. */
  awaitingKey?: string
  /** Row key holding "3 of 7" for a partly observed week/month. The "Days with data"
   *  column shows only when some row has one. Default 'days_with_data'. */
  coverageKey?: string
  isEmpty: boolean
  emptyHint?: string
  /** When the card is empty: a one-line explanation + optional action instead of the tall "No data" block,
   *  and no chart height reserved (U5). `isEmpty` describes the CHART: with this set, "Show table" still
   *  shows the table when `tableRows` has rows, so a table/CSV can offer what the chart cannot plot. */
  emptyState?: Pick<CompactEmptyStateProps, 'text' | 'action'>
  /** The chart. */
  children: React.ReactNode
}

const ICON_BUTTON = cn(
  'inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40',
  TAP_ICON_MD,
)

export function StatChartCard({
  title, metricKeys, description, headerSlot, filename, tableRows, tableColumns, awaitingKey, coverageKey,
  isEmpty, emptyHint, emptyState, children,
}: StatChartCardProps) {
  const [showTable, setShowTable] = useState(false)
  const [pngError, setPngError] = useState<string | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  // The ONE column list for the table view and the CSV.
  const columns = expandTableColumns(tableColumns, tableRows, { awaitingKey, coverageKey })
  const csvColumns: ColumnDef<TableRow>[] = columns.map((c) => ({ label: c.label, field: c.key }))

  // With a compact empty state the table toggle still works whenever there are rows to show.
  const showEmpty = isEmpty && !(emptyState && showTable && tableRows.length > 0)

  const handleCsv = () => downloadCSV(filename, tableRows, csvColumns)

  const handlePng = async () => {
    setPngError(null)
    if (!bodyRef.current) return
    try {
      const dataUrl = await toPng(bodyRef.current, { pixelRatio: 2, backgroundColor: '#ffffff' })
      const a = document.createElement('a')
      a.href = dataUrl
      a.download = `${filename}.png`
      a.click()
    } catch {
      // signed-out-ok: client-side DOM-to-image export, no server action is called in this try
      setPngError('Could not export image — try again.')
    }
  }

  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium">{title}</h3>
            <CoverageChip metricKeys={metricKeys} />
          </div>
          {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
          {headerSlot && <div className="mt-1.5">{headerSlot}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={handleCsv}
            className={ICON_BUTTON}
            aria-label="Export CSV"
            title="Export CSV"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={handlePng}
            className={ICON_BUTTON}
            aria-label="Export PNG"
            title="Export PNG"
          >
            <ImageDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setShowTable((v) => !v)}
            aria-pressed={showTable}
            className={ICON_BUTTON}
            aria-label={showTable ? 'Show chart' : 'Show table'}
            title={showTable ? 'Show chart' : 'Show table'}
          >
            <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {pngError && (
        <p role="status" aria-live="polite" className="mt-1 text-right text-xs text-danger-fg">
          {pngError}
        </p>
      )}

      <div ref={bodyRef} className={emptyState && showEmpty ? 'mt-2 bg-card' : 'mt-3 bg-card'}>
        {showEmpty ? (
          emptyState ? (
            <CompactEmptyState text={emptyState.text} action={emptyState.action} />
          ) : (
            <div className="py-10 text-center">
              <p className="text-sm text-muted-foreground">No data in the selected range.</p>
              {emptyHint && <p className="mt-1 text-xs text-muted-foreground">{emptyHint}</p>}
            </div>
          )
        ) : showTable ? (
          <div className="overflow-x-auto">
            <Table className="text-xs">
              <TableCaption className="sr-only">{title} — data table</TableCaption>
              <TableHeader>
                <TableRow>
                  {columns.map((c) => (
                    <TableHead key={c.key} scope="col" className="text-xs">{c.label}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {tableRows.map((row, i) => (
                  <TableRow key={i}>
                    {columns.map((c) => (
                      <TableCell key={c.key} className="text-xs">
                        {row[c.key] === null || row[c.key] === undefined ? '—' : String(row[c.key])}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          children
        )}
      </div>
    </div>
  )
}
