'use client'

// components/doc201/ChaseGrid.tsx
//
// The unified on-screen chase grid: ONE sortable, paginated grid over every
// in-scope guard, with the chase route (walk-in / clinic / licence) demoted to
// a filter chip row above it. Replaces the three route SECTIONS
// (ChaseRouteSection.tsx) that used to tile the whole page — see
// lib/doc201/chase-list.ts for the measured 44%-duplicate-rows reason the
// split had to go.
//
// This component owns the document selection, sort and pagination; the caller (a
// server page) supplies every in-scope GuardDocRow unfiltered plus base hrefs.
//
// THE SELECTION. The preset chips and the "Documents" multi-select are two
// views of ONE value, the `?types=` include-list (lib/doc201/doc-selection.ts).
// An excluded document disappears everywhere at once: its grid column, the
// guards whose only gap it was, the header counts, the guard's chips, the
// on-screen Bring-original notes, and every download (PDF, Excel, the
// Bring-originals checklist), because they all derive from the same selection
// object. That replaces the earlier design where a chip narrowed WHICH GUARDS
// showed but the grid always rendered all eight columns and the page header
// counted the whole site regardless: the owner wants to drop items such as Drug
// Test, Neuro-Psych and APE from the chase list, and a column or a count that
// still described them would contradict the list beside it.
//
// SHALLOW URL, CLIENT COUNTS. `?types=` is written shallow (a History API
// replace, no server round trip) because the server does not read it: the
// initial selection comes from `useSearchParams()`, which is the real URL on
// the server render too, so a pasted link paints the right columns and counts
// on the first frame. The header counts therefore render HERE, from the same
// rows + selection, via the `heading` slot: a count the server computed would
// go stale the moment the URL moved without it (CLAUDE.md: client-only URL
// params are written shallow, server-read ones via navigation).

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import GuardDocGrid from '@/components/doc201/GuardDocGrid'
import ChaseRouteChips, { CHASE_ROUTE_CHIP_DEFS, type ChaseRouteChipOption } from '@/components/doc201/ChaseRouteChips'
import DocSelectControl from '@/components/doc201/DocSelectControl'
import PaperSelect from '@/components/doc201/PaperSelect'
import { type PaperSize } from '@/lib/doc201/pdf/paper'
import { MobileSort, type MobileSortOption } from '@/components/tables/MobileSortSelect'
import TablePagination, { usePagination } from '@/components/tables/TablePagination'
import { useTableSort, type SortGetters } from '@/components/tables/table-sort'
import { DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import {
  buildChaseListRows, chaseListTotals, chaseSelectionRows,
  type Doc201ChaseListCounts, type Doc201ChaseListRow,
} from '@/lib/doc201/chase-list'
import {
  DOC201_FULL_SELECTION, docSelectionScopeLabel, parseDocSelection, presetDocSelection, sameDocSelection,
  selectionDocKeys, serializeDocSelection, withDocSelectionParam, type Doc201DocSelection,
} from '@/lib/doc201/doc-selection'
import { CHASE_ROUTE_CUSTOM_KEY, routeKeyForSelection } from '@/lib/doc201/chase-routes'
import type { GuardDocRow } from '@/lib/doc201/portal-rows'

const PAGE_SIZE = 25
// Own key, distinct from RankedSection's `ef-ranked-paper` and
// ExpiringFilesView's `ef-portal-chase-paper` — the admin detachment grid,
// the Overview pack, and the supervisor portal are different surfaces used
// by different people, so one person's paper choice should not silently
// change what another sees.
const PAPER_STORAGE_KEY = 'ef-chase-grid-paper'

/** Count line: expired / never filed / expiring / guards, plus the scope label when the list is narrowed. Lifted from
 *  ChaseRouteSection.tsx's CountLine so the screen never words the same counts differently depending on which surface renders them. */
function CountLine({
  counts, scopeLabel, dataAsOfLabel, large = false,
}: { counts: Doc201ChaseListCounts; scopeLabel: string | null; dataAsOfLabel?: string | null; large?: boolean }) {
  const dot = <span className="text-gray-400">·</span>
  return (
    <p data-testid="chase-count-line" className={`flex flex-wrap items-center gap-x-1.5 text-gray-600 ${large ? 'mt-1 text-sm' : 'text-xs'}`}>
      <span className="font-semibold text-red-700">{counts.expiredDocs} expired</span>
      {dot}
      <span className="font-semibold text-red-700">{counts.missingDocs} never filed</span>
      {dot}
      <span className="font-semibold text-amber-700">{counts.expiringDocs} expiring ≤30d</span>
      {dot}
      <span>
        across {counts.guards} guard{counts.guards === 1 ? '' : 's'}
      </span>
      {scopeLabel && (
        <>
          {dot}
          <span data-testid="chase-scope-label" className="font-medium text-blue-700">{scopeLabel}</span>
        </>
      )}
      {dataAsOfLabel && (
        <>
          {dot}
          <span>{dataAsOfLabel}</span>
        </>
      )}
    </p>
  )
}

export default function ChaseGrid({
  rows,
  isAdmin,
  showDetachment = false,
  pdfHref = null,
  xlsxHref = null,
  syncUrl = false,
  pendingKeys,
  highlightGuardId = null,
  bringOriginalsHref = null,
  heading,
  dataAsOfLabel = null,
}: {
  /** EVERY in-scope guard, one row each — unfiltered. Chip selection narrows
   *  this down; nothing upstream pre-filters by route. */
  rows: GuardDocRow[]
  isAdmin: boolean
  showDetachment?: boolean
  /** Base PDF href WITHOUT a ?types= param, e.g. ".../detachment/<id>/pdf". Null hides the button. */
  pdfHref?: string | null
  /** Base Excel href WITHOUT a ?types= param, e.g. ".../detachment/<id>/xlsx". Null hides the button. */
  xlsxHref?: string | null
  /** Base href of the "Hard copies to bring" checklist PDF (WITHOUT ?paper=), e.g. ".../bring-originals/pdf?det=<id>". Null hides the link. */
  bringOriginalsHref?: string | null
  /** employee id -> "Bring original" markers under each guard (admin chase list); same data and wording as the chase-list PDF.
   *  Unfiltered: the grid applies the document selection itself (each note carries its docKey). */
  /** Page title block (server-rendered node). When given, the count line renders directly beneath it, as the page header's counts. */
  heading?: ReactNode
  /** "last import …" suffix of the header count line (heading mode only). */
  dataAsOfLabel?: string | null
  /** When true, the selection is read from, and mirrored (shallow) into, the URL's ?types= param. */
  syncUrl?: boolean
  pendingKeys?: readonly string[]
  highlightGuardId?: string | null
}) {
  const { readParams, writeParams } = useUrlParams()
  const searchParams = useSearchParams()

  const routeOptions = CHASE_ROUTE_CHIP_DEFS

  // The selection the page opened with: a pasted `?types=` link paints its own columns on the first frame (useSearchParams is the real
  // URL during the server render too). "Reset" returns to it.
  const [initialSelection] = useState<Doc201DocSelection>(() =>
    syncUrl ? parseDocSelection(searchParams?.get('types')) : DOC201_FULL_SELECTION,
  )
  const [selection, setSelection] = useState<Doc201DocSelection>(initialSelection)
  const selected = routeKeyForSelection(selection)
  const docKeys = selection.keys as readonly Doc201GridKey[]
  // Persisted below — paper is a property of the printer standing in the
  // office, not of a particular print run. Same restore-on-mount /
  // persist-on-change shape as RankedSection.tsx's sort/typeView.
  const [paper, setPaper] = useState<PaperSize>('LETTER')
  const skipFirstPaperPersist = useRef(true)
  useEffect(() => {
    try {
      const rawPaper = localStorage.getItem(PAPER_STORAGE_KEY)
      if (rawPaper === 'LETTER' || rawPaper === 'LEGAL') setPaper(rawPaper)
    } catch {
      /* localStorage unavailable / private mode */
    }
  }, [])
  useEffect(() => {
    if (skipFirstPaperPersist.current) { skipFirstPaperPersist.current = false; return }
    try {
      localStorage.setItem(PAPER_STORAGE_KEY, paper)
    } catch {
      /* quota / private mode */
    }
  }, [paper])

  // Each chip's count is guards, not documents — buildChaseListRows already
  // returns one row per guard, so `.length` IS the count. Recomputed per chip
  // whenever `rows` changes (a page refresh, a renewal verified elsewhere).
  const chipOptions = useMemo<ChaseRouteChipOption[]>(
    () => routeOptions.map((o) => ({ ...o, count: buildChaseListRows(rows, o.keys).length })),
    [routeOptions, rows],
  )

  // The matching preset chip, or null for a hand-picked set (then NO chip is lit).
  const selectedOption = useMemo(() => chipOptions.find((o) => o.key === selected) ?? null, [chipOptions, selected])
  const scopeLabel = docSelectionScopeLabel(selection)

  // The printed list and the on-screen set are the SAME selection, sharing the
  // SAME builder call — not two readers independently deciding "who's on the
  // chase list". That is what guarantees the grid and the Download-PDF button
  // beside it can never describe different populations of guards, even as the
  // eight columns' underlying state changes under them.
  const list: Doc201ChaseListRow[] = useMemo(
    () => buildChaseListRows(rows, selectionDocKeys(selection)),
    [rows, selection],
  )
  // Rows carry the SELECTION's counters (a guard's "2 expired" chip counts visible columns only).
  const visible: GuardDocRow[] = useMemo(() => chaseSelectionRows(rows, list), [rows, list])

  // Sort getters, shared shape with ExpiringFilesView's guardGetters. They
  // cover the full grid key set so the mobile sort list and a stale sort key
  // can never find a missing getter; a sort on a column that gets unticked is
  // cleared below.
  const guardGetters = useMemo<SortGetters<GuardDocRow>>(() => {
    const g: SortGetters<GuardDocRow> = {
      guard: (r) => r.guard.fullName,
      code: (r) => r.guard.guardCode ?? '',
      detachment: (r) => r.guard.detachmentName ?? '',
      urgency: (r) => (r.expiredCount > 0 ? r.worstOverdue : r.soonestDue === Infinity ? null : r.soonestDue),
    }
    for (const k of DOC201_GRID_KEYS) g[k] = (r) => r.cells[k]?.daysUntil ?? null
    return g
  }, [])

  // Unsorted (state === null) IS the default order: worst-first, inherited
  // from `visible` via chaseGuardRows. Sorting is opt-in on top of that.
  const guardSort = useTableSort(visible, guardGetters)

  const { state: sortState, setSort } = guardSort
  const sortedKey = sortState?.key ?? null
  useEffect(() => {
    if ((DOC201_GRID_KEYS as readonly string[]).includes(sortedKey ?? '') && !docKeys.includes(sortedKey as Doc201GridKey)) setSort(null)
  }, [sortedKey, docKeys, setSort])

  const pagination = usePagination(guardSort.rows, PAGE_SIZE)
  const { setPage } = pagination
  const pagedRows = pagination.slice

  // Reset to page 1 on a selection change — but not on mount, which would clobber a
  // deep link that seeded the selection (and, upstream, a highlighted
  // guard's page) before anything ever rendered. Same guard ExpiringFilesView
  // uses for its own tab/search/doc-filter resets.
  const selectionParam = serializeDocSelection(selection)
  const mounted = useRef(false)
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; return }
    setPage(1)
  }, [selectionParam, setPage])

  // Mirror the selection into `?types=`. Undebounced — it changes on a click, not a
  // keystroke — mirroring ExpiringFilesView's `?doc=` effect exactly,
  // including the "skip if unchanged" guard so an in-flight write from a
  // sibling control is never clobbered. SHALLOW: nothing server-side reads
  // `types` on this page (the initial selection comes from useSearchParams and
  // the counts are computed above), so no navigation is needed.
  useEffect(() => {
    if (!syncUrl) return
    const nextParam = selectionParam ?? ''
    if ((readParams().get('types') ?? '') === nextParam) return
    writeParams((sp) => {
      if (selectionParam) sp.set('types', selectionParam)
      else sp.delete('types')
    }, { shallow: true })
  }, [syncUrl, selectionParam, readParams, writeParams])

  const mobileSortOptions: MobileSortOption[] = [
    { key: 'urgency', label: 'Most overdue', kind: 'number' },
    { key: 'guard', label: 'Guard', kind: 'text' },
    { key: 'code', label: 'Guard code', kind: 'text' },
    ...(showDetachment ? [{ key: 'detachment', label: 'Detachment', kind: 'text' as const }] : []),
    ...docKeys.map((k) => ({ key: k as string, label: DOC201_GRID_SHORT_LABELS[k], kind: 'number' as const })),
  ]

  // Every download carries the SAME selection (`?types=`), so a screen and its printout / spreadsheet can never disagree about who or what is on
  // the list. The Excel has no paper size.
  const pdfBase = pdfHref ? withDocSelectionParam(pdfHref, selection) : null
  const pdfUrl = pdfBase
    ? paper === 'LEGAL'
      ? `${pdfBase}${pdfBase.includes('?') ? '&' : '?'}paper=legal`
      : pdfBase
    : null
  const xlsxUrl = xlsxHref ? withDocSelectionParam(xlsxHref, selection) : null
  const bringBase = bringOriginalsHref ? withDocSelectionParam(bringOriginalsHref, selection) : null
  const bringUrl = bringBase
    ? paper === 'LEGAL'
      ? `${bringBase}${bringBase.includes('?') ? '&' : '?'}paper=legal`
      : bringBase
    : null
  const selectionName = selected === CHASE_ROUTE_CUSTOM_KEY ? 'the selected documents' : (selectedOption?.label.toLowerCase() ?? 'the selected documents')
  const pdfTitle = selected === 'all'
    ? 'Printable chase list — every route'
    : `Printable chase list — ${selectionName} only`
  const xlsxTitle = selected === 'all'
    ? 'Excel chase list — every route'
    : `Excel chase list — ${selectionName} only`

  const emptyMessage = selected === 'all'
    ? 'Nothing to chase — every guard here is current on every document.'
    : `Nothing to chase on ${selectionName} — every guard here is current on ${
        docKeys.length === 1 ? 'this document' : 'these documents'
      }.`

  const counts = chaseListTotals(list)

  return (
    <div className={heading ? 'space-y-6' : undefined}>
      {heading && (
        <div>
          {heading}
          <CountLine counts={counts} scopeLabel={scopeLabel} dataAsOfLabel={dataAsOfLabel} large />
        </div>
      )}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <ChaseRouteChips
              options={chipOptions}
              selected={selected}
              onSelect={(key) => {
                // A preset replaces the checkbox selection outright (it is a shortcut into it, not an extra filter on top).
                const def = routeOptions.find((o) => o.key === key)
                if (def) setSelection(presetDocSelection(def.keys))
              }}
            />
            <DocSelectControl
              selection={selection}
              onChange={setSelection}
              onReset={() => setSelection(initialSelection)}
              resetDisabled={sameDocSelection(selection, initialSelection)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <MobileSort options={mobileSortOptions} state={guardSort.state} setSort={guardSort.setSort} />
            {pdfUrl && <PaperSelect id="chase-grid-paper" value={paper} onChange={setPaper} />}
            {pdfUrl && (
              <a
                href={pdfUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={pdfTitle}
                className="inline-flex items-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 whitespace-nowrap"
              >
                Download PDF
              </a>
            )}
            {xlsxUrl && (
              <a
                href={xlsxUrl}
                download
                title={xlsxTitle}
                className="inline-flex items-center rounded-md border border-blue-600 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50 whitespace-nowrap"
              >
                Download Excel
              </a>
            )}
            {bringUrl && (
              <a
                href={bringUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Printable checklist of the paper originals HR is still waiting for"
                className="inline-flex items-center rounded-md border border-blue-600 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50 whitespace-nowrap"
              >
                Hard copies to bring
              </a>
            )}
          </div>
        </div>

        {/* Without a heading slot the count line sits above the grid (the original placement). */}
        {!heading && <CountLine counts={counts} scopeLabel={scopeLabel} />}

        {visible.length === 0 ? (
          <p className="rounded-md border border-gray-200 bg-gray-50 px-3 py-4 text-sm text-gray-500">
            {emptyMessage}
          </p>
        ) : (
          <>
            <GuardDocGrid
              rows={pagedRows}
              emphasis="chase"
              isAdmin={isAdmin}
              highlightGuardId={highlightGuardId}
              showDetachment={showDetachment}
              docKeys={docKeys}
              compact
              wrapCells
              pendingKeys={pendingKeys}
              sortState={guardSort.state}
              onToggleSort={guardSort.toggle}
            />
            <TablePagination {...pagination} />
          </>
        )}
      </div>
    </div>
  )
}
