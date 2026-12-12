// app/dashboard/admin/deployment/expiring-files/missing/MissingByDetachmentTable.tsx
'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import { SortableTh } from '@/components/tables/SortableTh'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import { DEFAULT_TABLE_PER_PAGE, TABLE_PER_PAGE_OPTIONS, TABLE_TH } from '@/lib/ui/table-styles'
import ChasePackButton from '../ChasePackButton'
import DetachmentDownloadMenu from '../DetachmentDownloadMenu'
import DetachmentSelectionBar from '../DetachmentSelectionBar'
import { packHref } from '@/lib/doc201/chase-downloads'
import { docSelectionFileSuffix, type Doc201DocSelection } from '@/lib/doc201/doc-selection'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { MissingByDetachmentNamed } from './queries'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type SortKey = 'rank' | 'name' | 'guards' | 'missing' | `type:${string}`
type Sort = { key: SortKey; dir: 'asc' | 'desc' }

const EXPIRING_FILES_PATH = '/dashboard/admin/deployment/expiring-files'

function detachmentHref(detachmentId: string): string {
  return `${EXPIRING_FILES_PATH}/detachment/${detachmentId}`
}

export default function MissingByDetachmentTable({
  rows,
  typeLabels,
  selection,
  emptyBecauseOfSelection = false,
}: {
  /** Already narrowed (counts, ranking) to the Documents selection by the parent. */
  rows: MissingByDetachmentNamed[]
  typeLabels: Record<string, string>
  /** The Documents selection: carried as `?types=` by every download and named in the CSV file. Omit for every document. */
  selection?: Doc201DocSelection
  /** The table is empty only because the selection removed every row (not because nothing is missing). */
  emptyBecauseOfSelection?: boolean
}) {
  const router = useRouter()
  const fileSuffix = selection ? docSelectionFileSuffix(selection) : ''
  // Sorting and paging cover the whole table (the rows are all loaded here: nothing is capped), the page is sliced AFTER the sort.
  const [sort, setSort] = useState<Sort>({ key: 'rank', dir: 'asc' })
  const [page, setPage] = useState(0)
  const [perPage, setPerPage] = useState(DEFAULT_TABLE_PER_PAGE)
  const [perPicked, setPerPicked] = useState(false)
  useRememberedPageSize('ef.missing.perPage', perPicked, perPage, (n) => { setPerPage(n); setPerPicked(true) }, { options: TABLE_PER_PAGE_OPTIONS })
  // The incoming order IS the ranking (most missing first); "#" keeps showing it whatever the column sort is.
  const rankOf = useMemo(() => new Map(rows.map((r, i) => [r, i + 1])), [rows])

  // Multi-row download (same components as the Overview table). Header box = every row of the table across all pages that is a real
  // detachment (the Unassigned bucket has no id); ticks survive paging.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set())
  const selectableIds = useMemo(() => rows.flatMap((r) => (r.detachmentId ? [r.detachmentId] : [])), [rows])
  useEffect(() => {
    setTicked((prev) => {
      const visible = new Set(selectableIds)
      const kept = [...prev].filter((id) => visible.has(id))
      return kept.length === prev.size ? prev : new Set(kept)
    })
  }, [selectableIds])
  const tickedIds = useMemo(() => selectableIds.filter((id) => ticked.has(id)), [selectableIds, ticked])
  const allTicked = selectableIds.length > 0 && tickedIds.length === selectableIds.length
  const someTicked = tickedIds.length > 0 && !allTicked
  const toggleTick = useCallback((id: string) => {
    setTicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // Only render/export a type column that at least one detachment has a gap
  // in — a column of zeros end to end is noise.
  const typeIds = useMemo(
    () => Object.keys(typeLabels).filter((id) => rows.some((r) => (r.perType[id] ?? 0) > 0)),
    [typeLabels, rows],
  )

  const sortedRows = useMemo(() => {
    const value = (r: MissingByDetachmentNamed): string | number => {
      if (sort.key === 'rank') return rankOf.get(r) ?? 0
      if (sort.key === 'name') return r.detachmentName
      if (sort.key === 'guards') return r.guards
      if (sort.key === 'missing') return r.missing
      return r.perType[sort.key.slice(5)] ?? 0
    }
    const dir = sort.dir === 'asc' ? 1 : -1
    // Ties fall back to the ranking so the order is stable and the same click always gives the same table.
    return [...rows].sort((x, y) => {
      const a = value(x); const b = value(y)
      const c = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
      return c * dir || (rankOf.get(x) ?? 0) - (rankOf.get(y) ?? 0)
    })
  }, [rows, sort, rankOf])
  const pages = Math.max(1, Math.ceil(sortedRows.length / perPage))
  const safePage = Math.min(page, pages - 1)
  const pageRows = useMemo(() => sortedRows.slice(safePage * perPage, safePage * perPage + perPage), [sortedRows, safePage, perPage])
  const pageIds = useMemo(() => new Set(pageRows.flatMap((r) => (r.detachmentId ? [r.detachmentId] : []))), [pageRows])
  // Text columns start A-Z; number columns start with the biggest gap (that is what the admin is hunting for).
  function toggleSort(key: SortKey) {
    setSort((cur) => (cur.key === key
      ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: key === 'name' || key === 'rank' ? 'asc' : 'desc' }))
    setPage(0)
  }
  const sortProps = (key: SortKey) => ({ active: sort.key === key, dir: sort.key === key ? sort.dir : null, onSort: () => toggleSort(key) })

  // CSV covers EVERY detachment, not just the current page — the on-screen
  // table is paged, and a half-exported table is a trap.
  const csvRows = useMemo(
    () => rows.map((r, i) => ({
      rank: i + 1,
      detachment: r.detachmentName,
      guards: r.guards,
      missing: r.missing,
      ...Object.fromEntries(typeIds.map((id) => [typeLabels[id] ?? id, r.perType[id] ?? 0])),
    })),
    [rows, typeIds, typeLabels],
  )
  const csvColumns = useMemo<ColumnDef<(typeof csvRows)[number]>[]>(
    () => [
      { label: 'Rank', field: 'rank' },
      { label: 'Detachment', field: 'detachment' },
      { label: 'Guards', field: 'guards' },
      { label: 'Missing docs', field: 'missing' },
      ...typeIds.map((id) => ({
        label: typeLabels[id] ?? id,
        field: typeLabels[id] ?? id,
      })),
    ] as ColumnDef<(typeof csvRows)[number]>[],
    [typeIds, typeLabels],
  )

  // App-wide clickable-row pattern (overview/RankedSection.tsx:284-298):
  // ignore clicks/keys originating inside an interactive child (the name
  // link), tabIndex + Enter/Space activation, focus ring on the row.
  function rowActivationProps(r: MissingByDetachmentNamed) {
    if (r.detachmentId == null) return {}
    const href = detachmentHref(r.detachmentId)
    return {
      onClick: (e: React.MouseEvent) => {
        if ((e.target as HTMLElement).closest('a,button,input,label')) return
        router.push(href)
      },
      tabIndex: 0,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.target !== e.currentTarget) return
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        router.push(href)
      },
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-sm font-semibold text-gray-900">Missing docs by detachment</h3>
          <p className="text-sm text-gray-600">
            Ranked by total &ldquo;No Record&rdquo; gaps among required documents for active guards.
          </p>
        </div>
        {rows.length > 0 && (
          <div className="flex items-center gap-2 flex-wrap">
            <ListExportMenu<(typeof csvRows)[number]>
              label="Missing docs by detachment"
              csv={{
                filename: `missing-docs-by-detachment${fileSuffix}`,
                columns: csvColumns,
                rows: csvRows,
              }}
            />
            {/* Matches the Overview ranked table's Print-pack button. The pack
                is roster-first since PR 3, so the guards counted here — the
                ones holding nothing at all — actually appear in it. Same
                progress button, because it is the same ~50s render. */}
            <ChasePackButton
              href={packHref('pdf', { selection })}
              label="Print pack (all detachments)"
              title="One PDF: cover index + a chase list for every detachment with expired, expiring or never-filed documents. Takes about a minute."
              fallbackFilename="201-chase-pack.pdf"
            />
            <ChasePackButton
              kind="xlsx"
              href={packHref('xlsx', { selection })}
              label="Excel pack (all detachments)"
              title="One workbook: an &quot;All guards&quot; sheet + a sheet for every detachment with expired, expiring or never-filed documents. Takes up to a minute."
              fallbackFilename="201-chase-pack.xlsx"
            />
          </div>
        )}
      </div>

      {rows.length === 0 ? (
        <p className="rounded-md border border-gray-200 bg-gray-50 px-3 py-4 text-sm text-gray-500">
          {emptyBecauseOfSelection
            ? 'No detachment is missing any of the selected documents.'
            : 'No missing required documents — every applicable guard has a record on file.'}
        </p>
      ) : (
        <>
          {/* `relative` keeps the sr-only header label inside this scroller: an
              absolute child escapes an unpositioned scroller and widens the page
              (the supervisors-portal TabBadge bug, 2026-10-06). */}
          <DetachmentSelectionBar
            detachmentIds={tickedIds}
            selection={selection}
            onClear={() => setTicked(new Set())}
            offPageCount={tickedIds.filter((id) => !pageIds.has(id)).length}
          />
          <div className="relative overflow-x-auto rounded-md border border-gray-200">
            <table className="min-w-full divide-y divide-gray-200 text-sm">
              <thead className="bg-gray-50">
                <tr>
                  <th scope="col" className="w-10 px-0 py-2 text-center">
                    <label className={cn(TAP_ICON_MD, 'flex items-center justify-center cursor-pointer')} title={`Tick every detachment in the table (${selectableIds.length}, across all pages)`}>
                      {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
                      <input
                        type="checkbox"
                        aria-label={`Select all ${selectableIds.length} detachments (every page)`}
                        checked={allTicked}
                        ref={(el) => { if (el) el.indeterminate = someTicked }}
                        onChange={() => setTicked(allTicked ? new Set() : new Set(selectableIds))}
                        disabled={selectableIds.length === 0}
                      />
                    </label>
                  </th>
                  <SortableTh label="#" {...sortProps('rank')} title="Sort by rank" />
                  <SortableTh label="Detachment" {...sortProps('name')} />
                  <SortableTh label="Guards" align="right" {...sortProps('guards')} />
                  <SortableTh label="Missing docs" align="right" {...sortProps('missing')} />
                  {/* One column per document that is missing somewhere: where each clearance gap is, not one joined text. */}
                  {typeIds.map((id) => (
                    <SortableTh key={id} label={typeLabels[id] ?? id} align="right" {...sortProps(`type:${id}`)} />
                  ))}
                  <th scope="col" className={`${TABLE_TH} text-right`}>Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {pageRows.map((r) => {
                  const clickable = r.detachmentId != null
                  return (
                    <tr
                      key={r.detachmentId ?? 'unassigned'}
                      {...rowActivationProps(r)}
                      className={
                        clickable
                          ? 'cursor-pointer hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500'
                          : ''
                      }
                    >
                      <td className="w-10 px-0 py-2 text-center" onClick={(e) => e.stopPropagation()}>
                        {clickable && (
                          <label className={cn(TAP_ICON_MD, 'flex items-center justify-center cursor-pointer')} onClick={(e) => e.stopPropagation()}>
                            {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
                            <input
                              type="checkbox"
                              aria-label={`Select ${r.detachmentName}`}
                              checked={ticked.has(r.detachmentId as string)}
                              onChange={() => toggleTick(r.detachmentId as string)}
                            />
                          </label>
                        )}
                      </td>
                      <td className="px-3 py-2 tabular-nums text-gray-500">{rankOf.get(r)}</td>
                      <td className="px-3 py-2 font-medium text-gray-900">
                        {clickable ? (
                          <Link
                            href={detachmentHref(r.detachmentId as string)}
                            title="Open this detachment's 201 files"
                            className={cn(TAP_MD, 'inline-flex items-center rounded underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
                          >
                            {r.detachmentName}
                          </Link>
                        ) : (
                          <span className="flex flex-col leading-tight">
                            <span>{r.detachmentName}</span>
                            {/* The largest single missing cluster in the org
                                (119 slots / 18 guards, 2026-08-25) and the one
                                no per-site sheet can carry — say so rather than
                                leaving a row that looks broken because it has
                                no link. It rides the bulk pack's trailing
                                "Unassigned" group instead. */}
                            <span className="text-[11px] font-normal text-gray-500">
                              No detachment on file — chase these from the bulk pack&apos;s Unassigned pages.
                            </span>
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-700">{r.guards}</td>
                      <td className="px-3 py-2 text-right tabular-nums font-bold text-red-600">{r.missing}</td>
                      {typeIds.map((id) => (
                        <td key={id} className="px-3 py-2 text-right tabular-nums text-gray-700">{r.perType[id] ?? 0}</td>
                      ))}
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {/* PDF (the former "Print" link) or Excel, for the selected documents. */}
                        {clickable && (
                          <DetachmentDownloadMenu detachmentId={r.detachmentId as string} detachmentName={r.detachmentName} selection={selection} />
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="overflow-hidden rounded-md border border-gray-200">
            {/* The shared pager: the Prev / Next targets are "p<N>" tokens handed back to onNavigate (no URL: the page lives in this table). */}
            <PaginationFooter
              page={safePage + 1}
              perPage={perPage}
              total={sortedRows.length}
              prevHref={safePage > 0 ? `p${safePage}` : null}
              nextHref={safePage + 1 < pages ? `p${safePage + 2}` : null}
              perPageOptions={TABLE_PER_PAGE_OPTIONS}
              onPerPageChange={(n) => { setPerPage(n); setPerPicked(true); setPage(0) }}
              onPageSelect={(p) => setPage(p - 1)}
              onNavigate={(href) => setPage(Number(href.slice(1)) - 1)}
              alwaysShow
            />
          </div>
        </>
      )}
    </div>
  )
}
