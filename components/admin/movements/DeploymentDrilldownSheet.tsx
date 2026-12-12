'use client'
// components/admin/movements/DeploymentDrilldownSheet.tsx
//
// Slide-over listing the guards behind any Deployment Report / Queue count.
// Two data modes: `rows` supplied by the caller (Report page — already
// fetched at render), or lazy self-fetch via the fetchDeploymentGuardRows
// server action keyed on (from, to, det) (Queue chips). All selection
// filtering happens client-side through the Task-1 helpers, i.e. the same
// classifier the aggregates use.

import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { deploymentOriginLabel } from '@/lib/movements/deployment-category'
import { DEPLOYMENT_ROWS_CEILING } from '@/lib/movements/deployment-rows'
import {
  filterRowsForSelection, groupDistinctGuards, selectionLabel,
  type DeploymentRow, type DrilldownSelection,
} from '@/lib/movements/deployment-drilldown'
import { fetchDeploymentGuardRows } from '@/app/dashboard/admin/deployment/guard-movement/deployment-report/actions'
import { actionFailureText } from '@/lib/ui/failure-text'

const PAGE_SIZE = 50

type CsvFlat = {
  guardName: string; guardCode: string; origin: string
  fromDetachment: string; toDetachment: string; effectiveDate: string; deployments: number
}
const CSV_COLUMNS: ColumnDef<CsvFlat>[] = [
  { label: 'Guard',           field: 'guardName' },
  { label: 'Guard code',      field: 'guardCode' },
  { label: 'Origin',          field: 'origin' },
  { label: 'From detachment', field: 'fromDetachment' },
  { label: 'To detachment',   field: 'toDetachment' },
  { label: 'Effective date',  field: 'effectiveDate' },
  { label: 'Deployments',     field: 'deployments' },
]

export default function DeploymentDrilldownSheet({
  selection, onClose, from, to, det, detName, rows: rowsProp, truncated: truncatedProp,
}: {
  selection: DrilldownSelection | null   // null = closed
  onClose: () => void
  from: string
  to: string
  det: string | null
  detName?: string | null
  /** Report page passes rows it already fetched; omit to lazy-fetch (Queue). */
  rows?: DeploymentRow[]
  /** Whether `rows` hit the loader ceiling — the sheet overlay hides the
   *  page-level banner, so the warning must repeat inside the sheet. */
  truncated?: boolean
}) {
  const [fetched, setFetched] = useState<{ key: string; rows: DeploymentRow[]; truncated: boolean } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [page, setPage] = useState(1)
  const [subGroup, setSubGroup] = useState<'all' | 'leave' | 'disciplinary'>('all')

  const fetchKey = `${from}|${to}|${det ?? ''}`
  const needsFetch = !rowsProp && selection !== null && fetched?.key !== fetchKey

  useEffect(() => {
    if (!needsFetch) return
    let cancelled = false
    setLoading(true); setError(null)
    fetchDeploymentGuardRows({ from, to, det })
      .then((res) => {
        if (cancelled) return
        if ('error' in res) setError(res.error)
        else setFetched({ key: fetchKey, rows: res.rows, truncated: res.truncated })
      })
      .catch((e) => { if (!cancelled) setError(actionFailureText(e, 'Failed to load deployment rows. Please try again.')) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [needsFetch, fetchKey, from, to, det])

  // Reset per-selection UI state when a new selection opens. Keyed on object
  // identity: callers build a fresh selection object per click, so re-clicking
  // the same count intentionally resets search/page too.
  useEffect(() => { setQ(''); setPage(1); setSubGroup('all') }, [selection])

  const allRows = rowsProp ?? (fetched?.key === fetchKey ? fetched.rows : [])
  const truncated = rowsProp ? (truncatedProp ?? false) : (fetched?.key === fetchKey ? fetched.truncated : false)

  const effectiveSelection: DrilldownSelection | null = useMemo(() => {
    if (!selection) return null
    if (selection.kind === 'category' && selection.category === 'back_to_duty' && subGroup !== 'all') {
      return { ...selection, subGroup }
    }
    return selection
  }, [selection, subGroup])

  const filtered = useMemo(
    () => (effectiveSelection ? filterRowsForSelection(allRows, effectiveSelection) : []),
    [allRows, effectiveSelection],
  )
  const isDistinct = selection?.kind === 'distinct'
  const distinct = useMemo(() => (isDistinct ? groupDistinctGuards(filtered) : []), [isDistinct, filtered])

  const needle = q.trim().toLowerCase()
  // Memoized: at the loader ceiling (~10k rows) re-filtering per render —
  // e.g. on every pagination click — is real jank; recompute only when the
  // source set or the query changes.
  const visibleMovements = useMemo(() => {
    if (isDistinct) return []
    if (!needle) return filtered
    return filtered.filter((r) =>
      (r.guardName ?? '').toLowerCase().includes(needle) || (r.guardCode ?? '').toLowerCase().includes(needle))
  }, [isDistinct, filtered, needle])
  const visibleDistinct = useMemo(() => {
    if (!isDistinct) return []
    if (!needle) return distinct
    return distinct.filter((g) =>
      (g.guardName ?? '').toLowerCase().includes(needle) || (g.guardCode ?? '').toLowerCase().includes(needle))
  }, [isDistinct, distinct, needle])
  const totalVisible = isDistinct ? visibleDistinct.length : visibleMovements.length
  const totalPages = Math.max(1, Math.ceil(totalVisible / PAGE_SIZE))
  const pageClamped = Math.min(page, totalPages)
  const slice = <T,>(a: T[]) => a.slice((pageClamped - 1) * PAGE_SIZE, pageClamped * PAGE_SIZE)

  // Built on demand at export-click time (ListExportMenu's lazy fetchRows
  // mode) — not eagerly per render, since the filtered set can be up to the
  // row ceiling (~10k) and would otherwise re-map on every keystroke.
  const buildCsvRows = (): CsvFlat[] => (isDistinct
    ? visibleDistinct.map((g) => ({ r: g.latest, n: g.deployments, name: g.guardName, code: g.guardCode }))
    : visibleMovements.map((r) => ({ r, n: 1, name: r.guardName, code: r.guardCode }))
  ).map(({ r, n, name, code }) => ({
    guardName: name ?? 'Unknown guard',
    guardCode: code ?? '—',
    origin: deploymentOriginLabel(r.priorStatus),
    fromDetachment: r.priorDetachmentName ?? '—',
    toDetachment: r.detachmentName ?? '—',
    effectiveDate: r.effectiveDate,
    deployments: n,
  }))

  const showSubChips = selection?.kind === 'category' && selection.category === 'back_to_duty' && !selection.subGroup

  return (
    <Sheet open={selection !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent side="right" className="flex w-full flex-col gap-3 overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>{selection ? selectionLabel(selection) : ''}</SheetTitle>
          <SheetDescription>
            {totalVisible.toLocaleString()} {isDistinct ? 'guard' : 'deployment'}{totalVisible === 1 ? '' : 's'} · {from} → {to}
            {det ? ` · ${detName ?? 'filtered detachment'}` : ''}
          </SheetDescription>
        </SheetHeader>

        {truncated && (
          <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            Showing the newest {DEPLOYMENT_ROWS_CEILING.toLocaleString('en-US')} deployments only — narrow the date window.
          </div>
        )}

        {showSubChips && (
          <div role="group" aria-label="Filter Back to Duty by" className="flex gap-1.5 text-xs">
            {(['all', 'leave', 'disciplinary'] as const).map((sg) => (
              <button key={sg} type="button" aria-pressed={subGroup === sg} onClick={() => { setSubGroup(sg); setPage(1) }}
                className={`rounded-full border px-2.5 py-1 capitalize ${subGroup === sg ? 'border-emerald-600 bg-emerald-50 text-emerald-700' : 'border-gray-200 text-gray-600 hover:bg-gray-50'} ${TAP_MD}`}>
                {sg === 'all' ? 'All' : sg}
              </button>
            ))}
          </div>
        )}

        <div className="flex items-center gap-2">
          <input
            value={q}
            onChange={(e) => { setQ(e.target.value); setPage(1) }}
            placeholder="Search name or code…"
            className={cn('w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-xs', TAP_MD)}
            aria-label="Search guards in this list"
          />
          <ListExportMenu label={selection ? selectionLabel(selection) : 'Deployment drilldown'} csv={{ filename: `deployment-drilldown-${from}_${to}.csv`, fetchRows: () => Promise.resolve(buildCsvRows()), columns: CSV_COLUMNS }} />
        </div>

        {loading ? (
          <div className="py-10 text-center text-sm text-gray-500">Loading…</div>
        ) : error ? (
          <div className="py-10 text-center text-sm text-red-600">{error}</div>
        ) : totalVisible === 0 ? (
          <div className="py-10 text-center text-sm text-gray-500">No guards match.</div>
        ) : (
          <ul className="divide-y divide-gray-100">
            {isDistinct
              ? slice(visibleDistinct).map((g) => (
                  <GuardRow key={g.guardId} r={g.latest} name={g.guardName} code={g.guardCode} badge={g.deployments > 1 ? `×${g.deployments}` : null} />
                ))
              : slice(visibleMovements).map((r) => (
                  <GuardRow key={r.id} r={r} name={r.guardName} code={r.guardCode} badge={null} />
                ))}
          </ul>
        )}

        {totalPages > 1 && (
          <div className="flex items-center justify-between pt-1 text-xs text-gray-600">
            <button type="button" disabled={pageClamped <= 1} onClick={() => setPage(pageClamped - 1)}
              className={cn('rounded border border-gray-300 px-2 py-1 disabled:opacity-40', TAP_MD)}>Prev</button>
            <span>Page {pageClamped} of {totalPages}</span>
            <button type="button" disabled={pageClamped >= totalPages} onClick={() => setPage(pageClamped + 1)}
              className={cn('rounded border border-gray-300 px-2 py-1 disabled:opacity-40', TAP_MD)}>Next</button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}

function GuardRow({ r, name, code, badge }: { r: DeploymentRow; name: string | null; code: string | null; badge: string | null }) {
  return (
    <li className="flex flex-col gap-0.5 py-2 text-sm">
      <div className="flex items-center gap-2">
        {name ? (
          <Link href={`/dashboard/admin/human-resources/employees/${r.guardId}`} className={cn('inline-flex items-center md:inline font-medium text-blue-700 hover:underline', TAP_MD)}>
            {name}
          </Link>
        ) : (
          <span className="font-medium text-gray-500">Unknown guard</span>
        )}
        <span className="text-xs text-gray-500">{code ?? '—'}</span>
        {badge && <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">{badge}</span>}
        <Link href={`/dashboard/admin/deployment/guard-movement/${r.id}`} className={cn('inline-flex items-center md:inline ml-auto text-xs text-blue-600 hover:underline', TAP_MD)}>
          View movement →
        </Link>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-gray-600">
        <span className="rounded-full bg-gray-100 px-1.5 py-0.5">{deploymentOriginLabel(r.priorStatus)}</span>
        <span>{r.priorDetachmentName ?? '—'} → {r.detachmentName ?? '—'}</span>
        <span className="text-gray-400">·</span>
        <span>{r.effectiveDate}</span>
      </div>
    </li>
  )
}
