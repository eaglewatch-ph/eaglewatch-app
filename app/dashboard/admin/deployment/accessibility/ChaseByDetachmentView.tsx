// app/dashboard/admin/deployment/accessibility/ChaseByDetachmentView.tsx
'use client'

// The Overdue tab's "By detachment" view: one ranked row per detachment with its payroll batch and No login yet / Never filed / Expired counts,
// a tick column, and the same download affordances as the Expiring files tables (a per-row menu, a selection bar for the ticked rows, one menu for
// everything). The rows come from the server's loadChaseGuards, the same data the By guard filter and the PDF / Excel are built from. A detachment
// name opens By guard filtered to it. Search, sort, page and page size are client-only and live in the URL (?dq= ?dsort= ?dpage= ?dper=, written
// shallow: the server never reads them), so reload and Back keep them; the pure logic is lib/accessibility/chase-detachment-table.ts.

import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { ChevronRight, X } from 'lucide-react'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import MobileSort, { type MobileSortOption } from '@/components/tables/MobileSortSelect'
import { SortableTh } from '@/components/tables/SortableTh'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { ListCard } from '@/components/ui/list-card'
import { Input } from '@/components/ui/input'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import DetachmentDownloadMenu from '../expiring-files/DetachmentDownloadMenu'
import DetachmentSelectionBar from '../expiring-files/DetachmentSelectionBar'
// The 201 audit's SA grouping, reused as is: the pure grouping (lib/doc201/sa-grouping.ts), the server read of the groups (page.tsx) and the
// on/off switch with its remembered choice (one preference for every table that groups chain stores by SA, default ON).
import SaGroupSwitch, { useSaGroupingPref } from '../expiring-files/overview/SaGroupSwitch'
import {
  SA_GROUPS_ERROR_NOTICE, flattenEntries, groupRows, groupTickState, hasAnyGroup, pageEntries, sortEntries, storeCountLabel, toggleGroupTicks,
  type SaGroupMap, type TopEntry,
} from '@/lib/doc201/sa-grouping'
import { accessibilityChaseHref } from '@/lib/accessibility/chase-downloads'
import type { ChaseDetachmentRow } from '@/lib/accessibility/chase'
import {
  DEFAULT_DETACHMENT_PER_PAGE, DETACHMENT_PARAMS, DETACHMENT_PER_PAGE_OPTIONS, aggregateChaseRows, compareChaseEntries, filterDetachmentRows,
  formatDetachmentSort, nextDetachmentSort, parseDetachmentPage, parseDetachmentPerPage, parseDetachmentSort,
  tickAllKeys, tickedKeysInOrder, type DetachmentSortKey,
} from '@/lib/accessibility/chase-detachment-table'

const NUM = 'px-3 py-2 text-right tabular-nums'
const SEARCH_DEBOUNCE_MS = 250
/** The phone's Sort list: the same six columns the table headers sort. */
const SORT_OPTIONS: MobileSortOption[] = [
  { key: 'name', label: 'Detachment', kind: 'text' }, { key: 'batch', label: 'Batch', kind: 'text' }, { key: 'noAccount', label: 'No login yet', kind: 'number' },
  { key: 'never', label: 'Never filed', kind: 'number' }, { key: 'expired', label: 'Expired', kind: 'number' }, { key: 'total', label: 'Total', kind: 'number' },
]

function SortTh({ label, sortKey, sort, onSort, right }: {
  label: string
  sortKey: DetachmentSortKey
  sort: ReturnType<typeof parseDetachmentSort>
  onSort: (key: DetachmentSortKey) => void
  right?: boolean
}) {
  const active = sort?.key === sortKey
  return <SortableTh label={label} active={active} dir={active ? sort!.dir : null} onSort={() => onSort(sortKey)} align={right ? 'right' : 'left'} />
}

export default function ChaseByDetachmentView({ rows, saGroups, saGroupsError }: {
  rows: ChaseDetachmentRow[]
  /** detachment id -> its (client, SA) group; absent = a plain row. A failed read passes {} + saGroupsError (flat list and a notice). */
  saGroups: SaGroupMap
  saGroupsError: boolean
}) {
  const { readParams, writeParams } = useUrlParams()
  const params = readParams()
  const urlQuery = params.get(DETACHMENT_PARAMS.q) ?? ''
  const sort = parseDetachmentSort(params.get(DETACHMENT_PARAMS.sort))
  const perPage = parseDetachmentPerPage(params.get(DETACHMENT_PARAMS.per))
  const requestedPage = parseDetachmentPage(params.get(DETACHMENT_PARAMS.page))

  // The search box keeps what is typed; the URL (and so the filter) follows after a short pause. A change that did not come from this box
  // (Back, a pasted link) is pulled into the box.
  const [text, setText] = useState(urlQuery)
  const lastWritten = useRef(urlQuery)
  useEffect(() => {
    if (urlQuery !== lastWritten.current) { lastWritten.current = urlQuery; setText(urlQuery) }
  }, [urlQuery])
  useEffect(() => {
    const next = text.trim()
    if (next === lastWritten.current) return
    const t = setTimeout(() => {
      lastWritten.current = next
      writeParams((q) => {
        if (next) q.set(DETACHMENT_PARAMS.q, next)
        else q.delete(DETACHMENT_PARAMS.q)
        q.delete(DETACHMENT_PARAMS.page)
      }, { shallow: true })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [text, writeParams])

  const matching = useMemo(() => filterDetachmentRows(rows, urlQuery), [rows, urlQuery])
  const hasGroups = !saGroupsError && hasAnyGroup(rows, (r) => r.detachmentId, saGroups)
  const [groupSa, setGroupSa] = useSaGroupingPref((kind) => {
    if (kind === 'followed' && hasGroups) writeParams((q) => { q.delete(DETACHMENT_PARAMS.page) }, { shallow: true })
  })
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const toggleExpanded = (key: string) => setExpanded((prev) => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })
  // The search filters the STORES first, so a group shows while any of its stores matches and its counts are the matching stores' sum.
  // Paging counts top-level entries (an expanded group never uses up page slots); with grouping off every row is its own entry.
  const entries = useMemo(
    () => sortEntries(
      groupRows(matching, { idOf: (r) => r.detachmentId, groups: saGroups, enabled: hasGroups && groupSa, aggregate: aggregateChaseRows }),
      compareChaseEntries(sort),
    ),
    [matching, saGroups, hasGroups, groupSa, sort],
  )
  const pageCount = Math.max(1, Math.ceil(entries.length / perPage))
  const page = Math.min(requestedPage, pageCount)
  const pageEntriesNow = pageEntries(entries, page, perPage)
  const sorted = useMemo(() => flattenEntries(entries), [entries])

  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  // Drop ticks for rows the search now hides, so "N selected" always counts rows you can see (and a later widening does not resurrect ticks
  // nobody remembers making). Ticks survive paging and sorting.
  useEffect(() => {
    setTicked((prev) => {
      const visible = new Set(matching.map((r) => r.key))
      const kept = [...prev].filter((k) => visible.has(k))
      return kept.length === prev.size ? prev : new Set(kept)
    })
  }, [matching])
  // Ticked keys in the table's current (searched, sorted) order: the order the links carry.
  const tickedKeys = useMemo(() => tickedKeysInOrder(sorted, ticked), [sorted, ticked])
  const onPageKeys = new Set(flattenEntries(pageEntriesNow).map((r) => r.key))
  const offPageCount = tickedKeys.filter((k) => !onPageKeys.has(k)).length
  const allTicked = matching.length > 0 && tickedKeys.length === matching.length

  const toggle = (key: string) => setTicked((prev) => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })

  const setPage = (page: number, push = true) => writeParams((q) => {
    if (page > 1) q.set(DETACHMENT_PARAMS.page, String(page))
    else q.delete(DETACHMENT_PARAMS.page)
  }, { shallow: true, push })
  const onSort = (key: DetachmentSortKey) => writeParams((q) => {
    const next = formatDetachmentSort(nextDetachmentSort(sort, key))
    if (next) q.set(DETACHMENT_PARAMS.sort, next)
    else q.delete(DETACHMENT_PARAMS.sort)
    q.delete(DETACHMENT_PARAMS.page)
  }, { shallow: true, push: true })
  // The phone's Sort list picks a column and direction directly, through the same ?dsort= write and page reset as the headers.
  const onSortPick = (s: { key: string; dir: 'asc' | 'desc' } | null) => writeParams((q) => {
    const next = formatDetachmentSort(s ? parseDetachmentSort(`${s.key}:${s.dir}`) : null)
    if (next) q.set(DETACHMENT_PARAMS.sort, next)
    else q.delete(DETACHMENT_PARAMS.sort)
    q.delete(DETACHMENT_PARAMS.page)
  }, { shallow: true, push: true })
  const onPerPage = (n: number) => writeParams((q) => {
    if (n === DEFAULT_DETACHMENT_PER_PAGE) q.delete(DETACHMENT_PARAMS.per)
    else q.set(DETACHMENT_PARAMS.per, String(n))
    q.delete(DETACHMENT_PARAMS.page)
  }, { shallow: true, push: true })
  const clearSearch = () => {
    setText('')
    lastWritten.current = ''
    writeParams((q) => { q.delete(DETACHMENT_PARAMS.q); q.delete(DETACHMENT_PARAMS.page) }, { shallow: true })
  }

  if (rows.length === 0) {
    return (
      <p className="rounded-lg border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
        Nothing to chase: every active roster member has a working login and has confirmed within the cycle.
      </p>
    )
  }

  const storeRow = (r: ChaseDetachmentRow, nested: boolean) => (
    <tr key={r.key} className={ticked.has(r.key) ? 'bg-info-bg' : undefined}>
      <td className="px-3 py-2">
        <input
          type="checkbox"
          aria-label={`Select ${r.detachmentName}`}
          className={TAP_ICON_MD}
          checked={ticked.has(r.key)}
          onChange={() => toggle(r.key)}
        />
      </td>
      <td className={cn('px-3 py-2 font-medium', nested && 'pl-9')}>
        <Link
          href={`?tab=overdue&view=guards&detachment=${r.key}`}
          className={cn(TAP_MD, 'inline-flex items-center text-link hover:underline')}
          title="Show these guards in the By guard view"
        >
          {r.detachmentName}
        </Link>
      </td>
      <td className="whitespace-nowrap px-3 py-2 tabular-nums">{r.batchNumber ?? '—'}</td>
      <td className={NUM}>{r.noAccount}</td>
      <td className={NUM}>{r.never}</td>
      <td className={NUM}>{r.expired}</td>
      <td className={`${NUM} font-semibold`}>{r.total}</td>
      <td className="px-3 py-2 text-right">
        <DetachmentDownloadMenu
          detachmentName={r.detachmentName}
          hrefs={{ pdf: accessibilityChaseHref('pdf', { keys: [r.key] }), xlsx: accessibilityChaseHref('xlsx', { keys: [r.key] }) }}
        />
      </td>
    </tr>
  )
  /** An SA group: a button over its stores with their counts summed; its box ticks every store and its PDF / Excel cover all of them. */
  const groupRow = (e: TopEntry<ChaseDetachmentRow>) => {
    const children = e.children ?? []
    const keys = children.map((c) => c.key)
    const open = expanded.has(e.key)
    const tick = groupTickState(keys, ticked)
    const label = e.label ?? e.row.detachmentName
    return (
      <tr key={e.key} className="bg-muted">
        <td className="px-3 py-2">
          <input
            type="checkbox"
            aria-label={`Select all ${storeCountLabel(children.length)} of ${label}`}
            className={TAP_ICON_MD}
            checked={tick.all}
            ref={(el) => { if (el) el.indeterminate = tick.some }}
            onChange={() => setTicked(toggleGroupTicks(keys, ticked))}
          />
        </td>
        <td className="px-3 py-2">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => toggleExpanded(e.key)}
            title={open ? 'Hide the stores of this group' : 'Show the stores of this group'}
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring')}
          >
            <ChevronRight aria-hidden="true" className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
            <span>{label}</span>
            <span className="text-xs font-normal text-muted-foreground">{storeCountLabel(children.length)}</span>
          </button>
        </td>
        <td className="px-3 py-2 text-muted-foreground">—</td>
        <td className={NUM}>{e.row.noAccount}</td>
        <td className={NUM}>{e.row.never}</td>
        <td className={NUM}>{e.row.expired}</td>
        <td className={`${NUM} font-semibold`}>{e.row.total}</td>
        <td className="px-3 py-2 text-right">
          <DetachmentDownloadMenu
            detachmentName={label}
            hrefs={{ pdf: accessibilityChaseHref('pdf', { keys }), xlsx: accessibilityChaseHref('xlsx', { keys }) }}
          />
        </td>
      </tr>
    )
  }
  const renderEntry = (e: TopEntry<ChaseDetachmentRow>) => {
    if (!e.children) return storeRow(e.row, false)
    return (
      <Fragment key={e.key}>
        {groupRow(e)}
        {expanded.has(e.key) && e.children.map((c) => storeRow(c, true))}
      </Fragment>
    )
  }

  /** Phone layout: one card per detachment (or SA group), the same numbers as the table row; the table is `md` and up. */
  const cardFor = (r: ChaseDetachmentRow, nested: boolean) => (
    <ListCard
      key={r.key}
      className={nested ? 'ml-4' : undefined}
      name={
        <span className="inline-flex flex-wrap items-center gap-2">
          <label className={cn('inline-flex items-center justify-center', TAP_ICON_MD)}>
            {/* tap-ok: the wrapping <label> is the 44px target below md */}
            <input type="checkbox" aria-label={`Select ${r.detachmentName}`} checked={ticked.has(r.key)} onChange={() => toggle(r.key)} />
          </label>
          <Link href={`?tab=overdue&view=guards&detachment=${r.key}`} className={cn(TAP_MD, 'inline-flex items-center text-link hover:underline')}>{r.detachmentName}</Link>
        </span>
      }
      fact={<>{r.total} to chase · batch {r.batchNumber ?? '—'}</>}
      menu={<DetachmentDownloadMenu detachmentName={r.detachmentName} hrefs={{ pdf: accessibilityChaseHref('pdf', { keys: [r.key] }), xlsx: accessibilityChaseHref('xlsx', { keys: [r.key] }) }} />}
      details={[
        { id: 'noAccount', label: 'No login yet', value: r.noAccount }, { id: 'never', label: 'Never filed', value: r.never },
        { id: 'expired', label: 'Expired', value: r.expired }, { id: 'total', label: 'Total', value: r.total },
      ]}
    />
  )
  const cardEntry = (e: TopEntry<ChaseDetachmentRow>) => {
    if (!e.children) return cardFor(e.row, false)
    const label = e.label ?? e.row.detachmentName
    const keys = e.children.map((c) => c.key)
    const tick = groupTickState(keys, ticked)
    return (
      <div key={e.key} className="space-y-2">
        <ListCard
          name={<span className="inline-flex flex-wrap items-center gap-2">
            <label className={cn('inline-flex items-center justify-center', TAP_ICON_MD)}>
              {/* tap-ok: the wrapping <label> is the 44px target below md */}
              <input
                type="checkbox"
                aria-label={`Select all ${storeCountLabel(e.children.length)} of ${label}`}
                checked={tick.all}
                ref={(el) => { if (el) el.indeterminate = tick.some }}
                onChange={() => setTicked(toggleGroupTicks(keys, ticked))}
              />
            </label>
            <button type="button" aria-expanded={expanded.has(e.key)} onClick={() => toggleExpanded(e.key)} className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-left')}>
              <ChevronRight aria-hidden="true" className={cn('h-4 w-4 shrink-0 transition-transform', expanded.has(e.key) && 'rotate-90')} />{label}
            </button>
          </span>}
          fact={<>{e.row.total} to chase · {storeCountLabel(e.children.length)}</>}
          menu={<DetachmentDownloadMenu detachmentName={label} hrefs={{ pdf: accessibilityChaseHref('pdf', { keys: e.children.map((c) => c.key) }), xlsx: accessibilityChaseHref('xlsx', { keys: e.children.map((c) => c.key) }) }} />}
          details={[]}
        />
        {expanded.has(e.key) && e.children.map((c) => cardFor(c, true))}
      </div>
    )
  }

  const tickAllLabel = `Tick all ${matching.length} ${urlQuery ? 'matching ' : ''}detachment${matching.length === 1 ? '' : 's'}, on every page`

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {rows.length} detachment{rows.length === 1 ? '' : 's'} with roster staff to chase. Tick the ones you want, or download everything.
        </p>
        <DetachmentDownloadMenu
          detachmentName="all detachments"
          size="sm"
          hrefs={{ pdf: accessibilityChaseHref('pdf'), xlsx: accessibilityChaseHref('xlsx') }}
        />
      </div>
      {hasGroups && (
        <div className="flex justify-end">
          <SaGroupSwitch checked={groupSa} onChange={(on) => { setGroupSa(on); writeParams((q) => { q.delete(DETACHMENT_PARAMS.page) }, { shallow: true }) }} />
        </div>
      )}
      {saGroupsError && (
        <Alert role="status"><AlertDescription>{SA_GROUPS_ERROR_NOTICE}</AlertDescription></Alert>
      )}
      <div className="relative max-w-sm">
        <Input
          // WebKit's built-in clear glyph is suppressed: the × below is ours, and two side by side reads as a bug.
          type="search"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
          aria-label="Search detachments by name or batch number"
          placeholder="Search detachment or batch"
          className={cn(TAP_MD, 'pr-10 [&::-webkit-search-cancel-button]:appearance-none')}
        />
        {text && (
          <button
            type="button"
            onClick={clearSearch}
            aria-label="Clear search"
            className={cn(TAP_ICON_MD, 'absolute inset-y-0 right-0 inline-flex items-center justify-center px-2 text-muted-foreground hover:text-foreground')}
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
      </div>
      <DetachmentSelectionBar
        detachmentIds={tickedKeys}
        offPageCount={offPageCount}
        onClear={() => setTicked(new Set())}
        hrefFor={(kind, o) => accessibilityChaseHref(kind, { keys: o.detachmentIds, layout: o.layout })}
        filenameBase="accessibility-chase-pack-selection"
        storeWord="detachment"
      />
      {matching.length === 0 ? (
        <p role="status" className="rounded-lg border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
          No detachments match &ldquo;{urlQuery}&rdquo;.{' '}
          <button type="button" onClick={clearSearch} className={cn(TAP_MD, 'inline-flex items-center text-link hover:underline')}>
            Clear search
          </button>
        </p>
      ) : (
        <>
        {/* Phone: the Sort list and the tick-all box the table headers give on desktop, then the cards. */}
        <div className="flex flex-wrap items-center justify-between gap-2 md:hidden">
          <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm')}>
            {/* tap-ok: the wrapping <label> is the 44px target below md */}
            <input
              type="checkbox"
              title={tickAllLabel}
              checked={allTicked}
              onChange={() => setTicked(allTicked ? new Set() : tickAllKeys(matching))}
            />
            Tick all {matching.length}
          </label>
          <div className="[&_select]:min-h-[44px]"><MobileSort options={SORT_OPTIONS} state={sort} setSort={onSortPick} /></div>
        </div>
        <div className="space-y-2 md:hidden">{pageEntriesNow.map((e) => cardEntry(e))}</div>
        <div className="overflow-hidden rounded-lg border bg-card">
        <div className="hidden overflow-x-auto md:block">
          <table className="min-w-full divide-y text-sm">
            <thead className="bg-muted">
              <tr>
                <th scope="col" className="w-10 px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label={tickAllLabel}
                    title={tickAllLabel}
                    className={TAP_ICON_MD}
                    checked={allTicked}
                    onChange={() => setTicked(allTicked ? new Set() : tickAllKeys(matching))}
                  />
                </th>
                <SortTh label="Detachment" sortKey="name" sort={sort} onSort={onSort} />
                <SortTh label="Batch" sortKey="batch" sort={sort} onSort={onSort} />
                <SortTh label="No login yet" sortKey="noAccount" sort={sort} onSort={onSort} right />
                <SortTh label="Never filed" sortKey="never" sort={sort} onSort={onSort} right />
                <SortTh label="Expired" sortKey="expired" sort={sort} onSort={onSort} right />
                <SortTh label="Total" sortKey="total" sort={sort} onSort={onSort} right />
                <th scope="col" className="w-12 px-3 py-2"><span className="sr-only">Download</span></th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {pageEntriesNow.map((e) => renderEntry(e))}
            </tbody>
          </table>
        </div>
          <PaginationFooter
            page={page}
            perPage={perPage}
            total={entries.length}
            prevHref={page > 1 ? '#prev' : null}
            nextHref={page < pageCount ? '#next' : null}
            perPageOptions={DETACHMENT_PER_PAGE_OPTIONS}
            onPerPageChange={onPerPage}
            onPageSelect={(p) => setPage(p)}
            onNavigate={(href) => setPage(href === '#next' ? page + 1 : page - 1)}
            alwaysShow
          />
        </div>
        </>
      )}
    </div>
  )
}
