'use client'
// components/dashboard/anomalies/AnomalyListPage.tsx
// Shared client component for anomaly drill-down pages (density-pref aware).
// Renders a page heading, CSV export menu, a scannable table (paginated), and
// a pagination footer. Each page (silent-detachments, guard-fatigue, understaffed)
// uses this.
//
// Pagination: page/perPage are read from searchParams by each page.tsx and
// passed down; the client <AnomalyListPagination> wrapper handles URL updates.
//
// De-noising: instead of a loud red "danger" badge on every row, a single
// summary chip (worst severity across all items) is shown once in the header.
// Rows use a subtle left-border accent + muted detail text — scannable, not loud.

import type { ReactNode } from 'react'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import type { Severity } from '@/lib/dashboard/anomalies/thresholds'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { AnomalyListPagination } from './AnomalyListPagination'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

type Props = {
  title: string
  subtitle?: string
  items: AnomalyItem[]
  /** The rule's query failed: `items` is empty because nothing could be read, so show "couldn't load" instead of the all-clear. */
  unavailable?: boolean
  filename: string
  page: number
  perPage?: number
  /** Optional node rendered above the table, inside the page container. */
  banner?: ReactNode
  /** Optional per-row action; when present, adds a right-aligned action column. */
  renderRowAction?: (item: AnomalyItem) => ReactNode
  /** Enables a leading checkbox column + renders `selectionToolbar`. */
  selectable?: boolean
  /** Ids currently selected (across all pages). */
  selectedIds?: Set<string>
  /** Toggle one row. */
  onToggleRow?: (id: string) => void
  /** Toggle every row on the CURRENT page (header checkbox). `checked` = new state. */
  onTogglePage?: (idsOnPage: string[], checked: boolean) => void
  /** Node rendered above the table (count + actions); supply with `selectable`. */
  selectionToolbar?: ReactNode
}

// NOTE: keep fields as plain string keys (not functions). AnomalyItem.subText is
// already a flat string, so a key suffices and csv-export coerces undefined -> ''.
// (This was a server component until the density-pref hook required a client
// boundary; string keys remain the simplest correct form.)
const CSV_COLUMNS: ColumnDef<AnomalyItem>[] = [
  { label: 'Name', field: 'name' },
  { label: 'Detail', field: 'subText' },
]

// Derive the worst severity across all items (for the single header chip).
function worstSeverity(items: AnomalyItem[]): Severity {
  if (items.some((i) => i.severity === 'danger')) return 'danger'
  if (items.some((i) => i.severity === 'warn')) return 'warn'
  return 'ok'
}

// Severity config for the header summary chip and row left-accent.
const SEVERITY_CONFIG: Record<
  Severity,
  { chipClass: string; dot: string; borderClass: string; label: string }
> = {
  danger: {
    chipClass: 'bg-red-50 text-red-700 ring-1 ring-red-200',
    dot: 'bg-red-500',
    borderClass: 'border-l-red-400',
    label: 'Needs attention',
  },
  warn: {
    chipClass: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200',
    dot: 'bg-amber-400',
    borderClass: 'border-l-amber-400',
    label: 'Needs review',
  },
  ok: {
    chipClass: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200',
    dot: 'bg-emerald-500',
    borderClass: 'border-l-emerald-400',
    label: 'All clear',
  },
}

export function AnomalyListPage({
  title, subtitle, items, unavailable, filename, page, perPage = 25, banner, renderRowAction,
  selectable, selectedIds, onToggleRow, onTogglePage, selectionToolbar,
}: Props) {
  const total = items.length
  const pageItems = items.slice((page - 1) * perPage, page * perPage)
  const pageIds = pageItems.map((i) => i.id)
  const allPageSelected = selectable && pageIds.length > 0 && pageIds.every((id) => selectedIds?.has(id))
  const somePageSelected = selectable && pageIds.some((id) => selectedIds?.has(id))
  const severity = total > 0 ? worstSeverity(items) : 'ok'
  const cfg = SEVERITY_CONFIG[severity]
  const { tableDensity } = useDisplayPrefs()
  const padYHead = densityPadY(tableDensity, 'py-2.5')
  const padY = densityPadY(tableDensity, 'py-3')

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      {/* Page header */}
      <header className="flex items-start justify-between gap-4 flex-wrap">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold text-gray-900">{title}</h1>
          <div className="flex items-center gap-2 flex-wrap">
            {subtitle && (
              <p className="text-sm text-gray-500">{subtitle}</p>
            )}
            {total > 0 && (
              <span
                className={`inline-flex items-center gap-1.5 text-xs font-semibold rounded-full px-2.5 py-0.5 ${cfg.chipClass}`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${cfg.dot}`} aria-hidden="true" />
                {cfg.label}
              </span>
            )}
          </div>
        </div>
        {total > 0 && (
          <ListExportMenu
            label={title}
            csv={{ filename, rows: items /* FULL set, not just this page */, columns: CSV_COLUMNS }}
          />
        )}
      </header>

      {banner}

      {selectable && selectionToolbar}

      {/* Table / empty state */}
      {total === 0 && unavailable ? (
        <LoadFailedAlert what="this check" />
      ) : total === 0 ? (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-5 py-8 text-center">
          <p className="text-sm font-medium text-emerald-700">
            No anomalies — all clear.
          </p>
        </div>
      ) : (
        <div className="rounded-lg border border-gray-200 bg-white overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50">
                {selectable && (
                  <th className={`px-4 ${padYHead} w-10`}>
                    {/* A real 44x44 box, not a hit slop. The slop was measured
                        on this exact shape in #1025 (MisfiledReassignList's w-10
                        select column) and reaches only 32-37px: every row paints
                        its own 44px square and the neighbours take the contested
                        pixels back, so only the last row ever gets the full 44.
                        The cell grows on a phone and reverts at md. */}
                    <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
                      {/* tap-ok: native checkbox — the wrapping <label> above is the 44x44 box and forwards the tap */}
                      <input
                        type="checkbox"
                        aria-label="Select all on this page"
                        className="h-4 w-4 rounded border-gray-300"
                        checked={!!allPageSelected}
                        ref={(el) => { if (el) el.indeterminate = !allPageSelected && !!somePageSelected }}
                        onChange={(e) => onTogglePage?.(pageIds, e.target.checked)}
                      />
                    </label>
                  </th>
                )}
                <th className={`px-4 ${padYHead} text-left text-xs font-semibold uppercase tracking-wide text-gray-500`}>
                  Name
                </th>
                <th className={`px-4 ${padYHead} text-left text-xs font-semibold uppercase tracking-wide text-gray-500`}>
                  Detail
                </th>
                {renderRowAction && (
                  <th className={`px-4 ${padYHead} text-right text-xs font-semibold uppercase tracking-wide text-gray-500`}>
                    Action
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {pageItems.map((item) => {
                const rowCfg = SEVERITY_CONFIG[item.severity]
                return (
                  <tr
                    key={item.id}
                    className={`border-l-2 hover:bg-gray-50 transition-colors ${rowCfg.borderClass}`}
                  >
                    {selectable && (
                      <td className={`px-4 ${padY} w-10`}>
                        <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
                          {/* tap-ok: native checkbox — the wrapping <label> above is the 44x44 box and forwards the tap */}
                          <input
                            type="checkbox"
                            aria-label={`Select ${item.name}`}
                            className="h-4 w-4 rounded border-gray-300"
                            checked={!!selectedIds?.has(item.id)}
                            onChange={() => onToggleRow?.(item.id)}
                          />
                        </label>
                      </td>
                    )}
                    <td className={`px-4 ${padY} font-medium text-gray-900`}>
                      <span className="inline-flex items-center gap-2">
                        {item.href ? (
                          <a
                            href={item.href}
                            className={cn('inline-flex items-center md:inline hover:underline text-blue-700', TAP_MD)}
                          >
                            {item.name}
                          </a>
                        ) : (
                          item.name
                        )}
                        {item.wouldLock && (
                          <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">Would lock</span>
                        )}
                      </span>
                    </td>
                    <td className={`px-4 ${padY} text-gray-500`}>
                      <span className="flex items-center gap-2 flex-wrap">
                        <span>{item.subText ?? '—'}</span>
                        {item.mapHref && (
                          <a
                            href={item.mapHref}
                            className={cn('inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-800 hover:underline whitespace-nowrap', TAP_MD)}
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3V6z"/><path d="M9 3v15M15 6v15"/></svg>
                            View on map
                          </a>
                        )}
                      </span>
                    </td>
                    {renderRowAction && (
                      <td className={`px-4 ${padY} text-right`}>
                        {renderRowAction(item)}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>

          {/* Pagination footer — client wrapper handles URL updates */}
          <AnomalyListPagination page={page} perPage={perPage} total={total} />
        </div>
      )}
    </div>
  )
}
