// app/dashboard/admin/audit-log/dtr-confirmations/pending/PendingDrillClient.tsx
//
// Client wrapper around QueuePageShell for the DTR pending drill. Read-only:
// no transitions, no bulk actions. All state is URL-driven; the server page
// re-filters/sorts/slices in memory on each navigation.
'use client'

import { useCallback } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import type { QueuePageConfig, SectionPayload } from '@/components/admin/queue-page/types'
import type { ActiveFilter } from '@/components/admin/queue-page/result-summary'
import { parseSort } from '@/lib/queue-page/sort'
import { PENDING_TAXONOMY, type PendingDrillRow } from './pending-config'
import { pendingColumns, pendingMobileFields } from './pending-columns'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const EXPORT_PATH = '/dashboard/admin/audit-log/dtr-confirmations/pending/export'

const NO_TRANSITIONS = {
  allowedTransitions: {},
  transitionsRequiringReason: new Set<string>(),
  transitionsWithOptionalReason: new Set<string>(),
  onTransition: async () => ({ ok: false as const, error: 'No transitions on this page.' }),
}

export default function PendingDrillClient(props: {
  sections: SectionPayload<PendingDrillRow>[]
  q: string
  client: string
  area: string
  clientOptions: string[]
  areaOptions: string[]
  sortRaw: string | null
  grandTotal: number
  metrics: { sites: number; cells: number; unassigned: number; oldestLabel: string }
  windowStart: string
  windowEnd: string
}) {
  const { sections, q, client, area, clientOptions, areaOptions, sortRaw, grandTotal, metrics } = props
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  const pushParams = useCallback(
    (updates: Record<string, string | null>) => {
      const sp = new URLSearchParams(searchParams?.toString() ?? '')
      for (const [k, v] of Object.entries(updates)) {
        if (v) sp.set(k, v)
        else sp.delete(k)
      }
      // Any filter/sort/page-size change resets both sections to page 1.
      sp.delete('unassigned_page')
      sp.delete('assigned_page')
      const qs = sp.toString()
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
    },
    [router, pathname, searchParams],
  )

  const clearHrefWithout = (key: string): string => {
    const sp = new URLSearchParams(searchParams?.toString() ?? '')
    sp.delete(key)
    sp.delete('unassigned_page')
    sp.delete('assigned_page')
    const qs = sp.toString()
    return qs ? `${pathname}?${qs}` : pathname
  }

  const activeFilters: ActiveFilter[] = [
    ...(q ? [{ key: 'q', label: `Search: “${q}”`, clearHref: clearHrefWithout('q') }] : []),
    ...(client ? [{ key: 'client', label: client, clearHref: clearHrefWithout('client') }] : []),
    ...(area ? [{ key: 'area', label: area, clearHref: clearHrefWithout('area') }] : []),
  ]

  const config: QueuePageConfig<PendingDrillRow> = {
    title: 'DTR confirmations pending',
    subtitle: `Sites with unconfirmed DTR cells, ${props.windowStart} → ${props.windowEnd}. Confirming happens on each site's DMC.`,
    statusTaxonomy: PENDING_TAXONOMY,
    ...NO_TRANSITIONS,
    columns: pendingColumns,
    mobileFields: pendingMobileFields,
    columnControls: true,
    storageKey: 'dtr-pending-drill',
    tableMinWidth: '1080px',
    resultSummary: {
      sectionTotals: sections.map((s) => s.totalRows),
      activeFilters,
      clearAllHref: pathname,
      noun: 'site',
      grandTotal,
    },
    metricConfig: {
      metrics: [
        { label: 'Pending sites', value: metrics.sites, tone: 'neutral' },
        {
          label: 'Pending cells',
          value: metrics.cells.toLocaleString(),
          tone: metrics.cells > 0 ? 'yellow' : 'neutral',
          hint: 'Unconfirmed DTR cells in the 30-day window',
        },
        {
          label: 'No accountable party',
          value: metrics.unassigned,
          tone: metrics.unassigned > 0 ? 'red' : 'neutral',
          hint: 'Sites with nobody assigned in detachment_supervisors',
        },
        { label: 'Oldest pending', value: metrics.oldestLabel, tone: 'neutral' },
      ],
    },
    filterConfig: {
      search: { placeholder: 'Search site, client, or accountable…', defaultValue: q },
      extraSlots: (
        <div className="flex items-center gap-2 text-xs text-gray-500">
          <FilterSelect label="Client" value={client} options={clientOptions} onCommit={(v) => pushParams({ client: v })} />
          <FilterSelect label="Area" value={area} options={areaOptions} onCommit={(v) => pushParams({ area: v })} />
        </div>
      ),
    },
    headerAction: <ExportCsvButton exportPath={EXPORT_PATH} label="Export CSV" />,
  }

  return (
    <QueuePageShell
      config={config}
      sections={sections}
      getRowId={(r) => r.id}
      getRowKind={(r) => r.status}
      clearFiltersHref={pathname}
      searchValue={q}
      activePillId={null}
      detachmentId={null}
      onSearchCommit={(v) => pushParams({ q: v || null })}
      onPillCommit={() => {}}
      onDetachmentCommit={() => {}}
      onPerPageCommit={(n) => pushParams({ per_page: String(n) })}
      sort={parseSort(sortRaw)}
      onSortCommit={(key, dir) => pushParams({ sort: key && dir ? `${key}:${dir}` : null })}
    />
  )
}

function FilterSelect({ label, value, options, onCommit }: {
  label: string
  value: string
  options: string[]
  onCommit: (value: string | null) => void
}) {
  return (
    <label className="flex items-center gap-1">
      {label}
      <select
        value={value}
        onChange={(e) => onCommit(e.target.value || null)}
        className={cn(TAP_SELECT_MD, 'rounded-md border border-gray-300 bg-white px-2 py-1 text-base md:text-xs')}
      >
        <option value="">All</option>
        {options.map((o) => (
          <option key={o} value={o}>{o}</option>
        ))}
      </select>
    </label>
  )
}
