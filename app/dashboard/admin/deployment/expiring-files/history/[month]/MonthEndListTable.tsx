// app/dashboard/admin/deployment/expiring-files/history/[month]/MonthEndListTable.tsx
'use client'

// The month-end outstanding list (#2048): what was outstanding at a past month-end, exactly as saved, with each row's live "Today" status in a visibly
// separate grey band. Filters and paging are URL-backed and server-read, so they navigate (writeParams with push), never write shallow. A month with no
// list, or a failed read, renders its own message: never an empty table that could be read as "nobody was outstanding".

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { useUrlParams } from '@/lib/use-url-params'
import { DOC201_GRID_KEYS, DOC201_GRID_FULL_LABELS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { DOC201_FILTER_VIEWS } from '@/lib/doc201/doc-filter-views'
import { monthYearLabel } from '@/lib/doc201/expired-history'
import {
  MONTH_END_PAGE_SIZE, type MonthEndFilters, type MonthEndListResult, type MonthEndMarker, type MonthEndRow, type NoListReason,
} from '@/lib/doc201/month-end-list'
import ChasePackButton from '../../ChasePackButton'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const NO_LIST_TEXT: Record<NoListReason, string> = {
  invalid: 'This is not a month with a saved list. Open a month from the Monthly history table.',
  before_feature: 'No list was saved for this month. Lists are available from November 2026.',
  not_frozen: 'This month has not been saved yet. Its list is saved when the month closes.',
  unavailable: 'The list for this month could not be saved; the totals are safe. An editor can rebuild it from the Monthly history card.',
}
export const LIST_ERROR_TEXT = 'The list is unavailable right now. Reload the page and try again.'
export const TODAY_BAND_NOTE = 'Worked out now, not part of the saved list'

const CHIP = 'inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800'
const SELECT = cn(TAP_SELECT_MD, 'w-full rounded-md border border-gray-300 bg-white px-3 text-base text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400 md:text-sm')

/** The document filter's choices: every type, each type alone, and the grouped views the history table offers (so a clicked grouped cell lands on a choice). */
const DOC_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'All documents' },
  ...DOC201_GRID_KEYS.map((k) => ({ value: k, label: DOC201_GRID_FULL_LABELS[k] })),
  ...DOC201_FILTER_VIEWS.filter((v) => v.keys && v.keys.length > 1).map((v) => ({ value: v.keys!.join(','), label: v.label })),
]

function SubLine({ marker }: { marker: MonthEndMarker }) {
  if (marker.rebuiltAt) {
    return (
      <p className="text-sm text-gray-600" data-testid="month-list-subline">
        List rebuilt on <PhtDateTime value={marker.rebuiltAt} preset="medium" />
        {marker.rebuiltByName ? ` by ${marker.rebuiltByName}` : ''}: names, detachments and &ldquo;Renewal awaiting check&rdquo; are as they were on that date, not at month-end.
      </p>
    )
  }
  if (marker.method === 'catch-up') {
    return (
      <p className="text-sm text-gray-600" data-testid="month-list-subline">
        Rebuilt on <PhtDateTime value={marker.frozenAt} preset="medium" /> (the month-end run was missed): detachments are as they were on that date.
      </p>
    )
  }
  return (
    <p className="text-sm text-gray-600" data-testid="month-list-subline">
      Saved <PhtDateTime value={marker.frozenAt} preset="medium" />
    </p>
  )
}

function TodayCell({ row }: { row: MonthEndRow }) {
  const t = row.today
  return (
    <div className="space-y-0.5">
      {t.kind === 'renewed' ? (
        <p className="font-medium text-emerald-700">Renewed: valid to <PhtDate ymd={t.validTo} /></p>
      ) : t.kind === 'pending' ? (
        <p className="font-medium text-amber-700">Renewal awaiting check</p>
      ) : t.kind === 'outstanding' ? (
        <p className="font-medium text-red-700">Still outstanding</p>
      ) : t.kind === 'left' ? (
        <p className="font-medium text-gray-700">Guard left</p>
      ) : t.kind === 'moved' ? (
        <p className="font-medium text-foreground">{row.nowAt ? `Moved to ${row.nowAt}` : 'Moved'}</p>
      ) : (
        <p className="font-medium text-gray-700">Record deleted</p>
      )}
      {row.movedTo && t.kind !== 'moved' && <p className="text-[11px] text-gray-500">Moved to {row.movedTo}</p>}
    </div>
  )
}

export default function MonthEndListTable({
  month, result, filters, detachmentLabel, today, downloadBase, backHref, profileBase,
}: {
  month: string | null // null = the URL's month was not a month at all
  result: MonthEndListResult
  filters: MonthEndFilters
  detachmentLabel: string
  /** The PHT date the Today column was worked out for. */
  today: string
  downloadBase: string
  backHref: string
  profileBase: string
}) {
  const searchParams = useSearchParams()
  const { writeParams, hrefWith } = useUrlParams()
  const heading = month ? `Outstanding 201 documents — as of end of ${monthYearLabel(month)}` : 'Outstanding 201 documents'

  // Filters navigate (the server reads them) and always return to page 1.
  const pushFilter = (overrides: Record<string, string | null>) =>
    writeParams((sp) => {
      for (const [k, v] of Object.entries(overrides)) { if (v == null || v === '') sp.delete(k); else sp.set(k, v) }
      if (!('page' in overrides)) sp.delete('page')
    }, { push: true })

  // Search: debounced, and a URL change from elsewhere repopulates the box.
  const [search, setSearch] = useState(filters.q)
  const typing = useRef(false)
  useEffect(() => { if (!typing.current) setSearch(filters.q) }, [filters.q])
  useEffect(() => {
    if (!typing.current) return
    const t = setTimeout(() => { typing.current = false; if (search.trim() !== filters.q) pushFilter({ q: search.trim() || null }) }, 400)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search])

  const docValue = filters.docs ? filters.docs.join(',') : ''
  const docOptions = DOC_OPTIONS.some((o) => o.value === docValue)
    ? DOC_OPTIONS
    : [...DOC_OPTIONS, { value: docValue, label: `Selected documents (${filters.docs!.map((k: Doc201GridKey) => DOC201_GRID_SHORT_LABELS[k]).join(', ')})` }]

  let body: React.ReactNode
  if (result.state === 'no_list') {
    body = <p role="status" className="rounded-md border border-gray-200 bg-gray-50 px-3 py-3 text-sm text-gray-700" data-testid="month-list-no-list">{NO_LIST_TEXT[result.reason]}</p>
  } else if (result.state === 'error') {
    body = <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-3 text-sm text-red-800" data-testid="month-list-error">{LIST_ERROR_TEXT}</p>
  } else {
    const { rows, total, page, marker } = result
    const lastPage = Math.max(1, Math.ceil(total / MONTH_END_PAGE_SIZE))
    const from = total === 0 ? 0 : (page - 1) * MONTH_END_PAGE_SIZE + 1
    const to = (page - 1) * MONTH_END_PAGE_SIZE + rows.length
    const pageHref = (p: number) => hrefWith((sp) => { if (p <= 1) sp.delete('page'); else sp.set('page', String(p)) })
    const downloadQuery = (() => { const sp = new URLSearchParams(searchParams.toString()); sp.delete('page'); return sp.toString() })()
    const downloadHref = `${downloadBase}/xlsx${downloadQuery ? `?${downloadQuery}` : ''}`
    body = (
      <>
        <SubLine marker={marker} />
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm font-medium text-gray-900" data-testid="month-list-count">
            {total.toLocaleString('en-PH')} document{total === 1 ? '' : 's'}
          </p>
          <span className="flex-1" />
          <ChasePackButton
            kind="xlsx"
            href={downloadHref}
            label="Download Excel"
            title="One Excel sheet of this list with the same filters, every page"
            fallbackFilename={`201-outstanding-${month}.xlsx`}
            disabled={total === 0}
            busyHint="Building the workbook. Keep this tab open."
          />
        </div>

        {total === 0 ? (
          <p className="rounded-md border border-gray-200 bg-gray-50 px-3 py-3 text-sm text-gray-700" data-testid="month-list-empty">
            {filters.docs || filters.detachmentId || filters.q || filters.today === 'outstanding' ? 'No documents match these filters.' : 'The saved list for this month is empty.'}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-max text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500">
                  <th className="py-2 pr-3 font-medium">Guard</th>
                  <th className="py-2 pr-3 font-medium">Employee no.</th>
                  <th className="py-2 pr-3 font-medium">Detachment (end of month)</th>
                  <th className="py-2 pr-3 font-medium">Document</th>
                  <th className="py-2 pr-3 font-medium">Expired on</th>
                  <th className="bg-gray-100 px-3 py-2 font-medium text-gray-700" data-testid="today-band-header">
                    Today (live)
                    <span className="block text-[11px] font-normal text-gray-500">{TODAY_BAND_NOTE}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.employeeId}|${r.docKey}`} className="border-b border-gray-100 align-top">
                    <td className="py-2 pr-3">
                      {r.today.kind === 'deleted' ? (
                        <span className="font-medium text-gray-900">{r.guardName || '(no name)'}</span>
                      ) : (
                        <Link href={`${profileBase}/${r.employeeId}?tab=documents`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-700 hover:underline')}>
                          {r.guardName || '(no name)'}
                        </Link>
                      )}
                    </td>
                    <td className="py-2 pr-3 tabular-nums text-gray-700">{r.employeeNo || '—'}</td>
                    <td className="py-2 pr-3 text-gray-700">{r.detachmentName ?? 'No detachment'}</td>
                    <td className="py-2 pr-3 text-gray-700">{DOC201_GRID_SHORT_LABELS[r.docKey]}</td>
                    <td className="py-2 pr-3 text-gray-700">
                      {r.outstandingExpiry ? <PhtDate ymd={r.outstandingExpiry} /> : '—'}
                      {r.pendingRenewal && <span className={cn(CHIP, 'ml-2')}>Renewal awaiting check</span>}
                    </td>
                    <td className="bg-gray-100 px-3 py-2"><TodayCell row={r} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {total > MONTH_END_PAGE_SIZE && (
          <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-2 text-sm text-gray-600">
            <span>Showing {from.toLocaleString('en-PH')}–{to.toLocaleString('en-PH')} of {total.toLocaleString('en-PH')}</span>
            <span className="flex items-center gap-2">
              {page > 1 ? <Link href={pageHref(page - 1)} className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-gray-300 px-3 hover:bg-gray-50')}>Previous</Link> : null}
              <span className="tabular-nums">Page {page} of {lastPage}</span>
              {page < lastPage ? <Link href={pageHref(page + 1)} className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-gray-300 px-3 hover:bg-gray-50')}>Next</Link> : null}
            </span>
          </nav>
        )}
      </>
    )
  }

  return (
    <div className="space-y-3">
      <div>
        <Link href={backHref} className={cn(TAP_MD, 'inline-flex items-center text-sm text-blue-700 hover:underline')}>← Monthly history</Link>
        <h1 className="text-xl font-semibold text-gray-900">{heading}</h1>
      </div>

      {month && result.state !== 'no_list' && (
        <div className="grid gap-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="month-list-doc" className="mb-1 block text-xs font-medium text-gray-500">Document</label>
            <select id="month-list-doc" value={docValue} onChange={(e) => pushFilter({ doc: e.currentTarget.value || null })} className={SELECT}>
              {docOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-gray-500">Detachment (end of month)</label>
            <DetachmentPicker
              key={filters.detachmentId ?? ''}
              name="month-list-detachment"
              defaultValue={filters.detachmentId ?? ''}
              defaultLabel={detachmentLabel}
              searchOpts={{ activeOnly: false }}
              placeholder="All detachments"
              onChange={(d) => pushFilter({ det: d?.id ?? null })}
            />
          </div>
          <div>
            <label htmlFor="month-list-search" className="mb-1 block text-xs font-medium text-gray-500">Guard</label>
            <input
              id="month-list-search"
              type="search"
              value={search}
              onChange={(e) => { typing.current = true; setSearch(e.currentTarget.value) }}
              placeholder="Name or employee number…"
              className={cn(TAP_MD, 'w-full rounded-md border border-gray-300 bg-white px-3 text-base text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400 md:text-sm')}
            />
          </div>
          <div>
            <label htmlFor="month-list-today" className="mb-1 block text-xs font-medium text-gray-500">Today</label>
            <select id="month-list-today" value={filters.today} onChange={(e) => pushFilter({ today: e.currentTarget.value === 'outstanding' ? 'outstanding' : null })} className={SELECT}>
              <option value="all">All</option>
              <option value="outstanding">Still outstanding only</option>
            </select>
          </div>
        </div>
      )}

      {body}
      {result.state === 'ok' && <p className="text-[11px] text-gray-400">The Today column is worked out as of {today} and changes as guards renew; the other columns are the saved record.</p>}
    </div>
  )
}
