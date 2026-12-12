// app/dashboard/admin/anomalies/misfiled-guards/MisfiledReassignList.tsx
'use client'
//
// Dedicated drill-down surface for "Guards filing at the wrong store". Unlike
// the other anomaly drills, this one does NOT reuse the shared generic
// AnomalyListPage (Name + single "Detail" blob) — the misfiled data has four
// distinct facts worth their own columns:
//   Guard (name + code) · Current detachment · Files to · Last filed
// plus the drift count (evidence) and a same-client / cross-client tag.
//
// Modelled on components/admin/movements/BorrowedView.tsx: shadcn Table + Badge,
// a home→actual route, sticky first column on horizontal scroll, a Cards/Table
// toggle (cards default on phones), client-side pagination, and click-to-sort on
// the drift count. Selection + the batch/per-row Reassign dialog + undo are
// carried over unchanged.

import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ArrowRight, ArrowDown, ArrowUp, Inbox } from 'lucide-react'
import type { BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from '@/components/ui/table'
import ViewToggle from '@/components/ui/ViewToggle'
import { useTableView } from '@/lib/use-table-view'
import { useCardColumns, CARD_GRID_CLASS } from '@/lib/use-card-columns'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useBulkUndoRunner } from '@/components/admin/movements/useBulkUndoRunner'
import ReassignMisfiledDialog from './ReassignMisfiledDialog'
import { undoReassignMisfiled, undoReassignMisfiledWithoutStore } from './actions'

// Flat, string-keyed row (safe across the RSC boundary + straight to CSV).
export type MisfiledRow = {
  id: string
  name: string
  guardCode: string
  homeName: string
  actualName: string
  recentSoundoffs: number
  lastFiled: string // 'YYYY-MM-DD' or ''
  clientRelation: 'same' | 'cross' | 'unknown'
  homeClient: string
  actualClient: string
  /** Human label for CSV export ('Same client' | 'Cross-client' | ''). */
  moveType: string
  href: string
}

type Props = {
  title: string
  subtitle?: string
  rows: MisfiledRow[]
  filename: string
  perPage?: number
  canReassign: boolean
}

const CSV_COLUMNS: ColumnDef<MisfiledRow>[] = [
  { label: 'Name', field: 'name' },
  { label: 'Guard code', field: 'guardCode' },
  { label: 'Current detachment', field: 'homeName' },
  { label: 'Files to', field: 'actualName' },
  { label: 'Sound-offs (45d)', field: 'recentSoundoffs' },
  { label: 'Last filed', field: 'lastFiled' },
  { label: 'Move type', field: 'moveType' },
]

// Date-only, pinned to noon UTC so the calendar day is stable across zones
// (CLAUDE.md #5 / lint:tz allows the noon-anchored form).
function fmtDate(d: string): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

function DriftBadge({ n }: { n: number }) {
  return (
    <Badge
      variant="outline"
      className="gap-0.5 border-sky-200 bg-sky-50 text-sky-700 tabular-nums"
      title={`${n} sound-offs at this store in the last 45 days`}
    >
      {n}× · 45d
    </Badge>
  )
}

function ClientTag({ row }: { row: MisfiledRow }) {
  if (row.clientRelation === 'unknown') return null
  if (row.clientRelation === 'same') {
    return (
      <Badge
        variant="outline"
        className="border-gray-200 bg-gray-50 text-gray-500"
        title={row.homeClient ? `Same client: ${row.homeClient}` : 'Same client'}
      >
        Same client
      </Badge>
    )
  }
  return (
    <Badge
      variant="outline"
      className="border-amber-200 bg-amber-50 text-amber-700"
      title={`Cross-client move: ${row.homeClient || '—'} → ${row.actualClient || '—'}`}
    >
      Cross-client
    </Badge>
  )
}

// ── Client-side pagination ──────────────────────────────────────────────────
function Pagination({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number
  pageSize: number
  total: number
  onPage: (n: number) => void
}) {
  const totalPages = Math.ceil(total / pageSize)
  if (totalPages <= 1) return null
  const start = (page - 1) * pageSize + 1
  const end = Math.min(page * pageSize, total)
  const pages: (number | '…')[] = []
  for (let n = 1; n <= totalPages; n++) {
    if (n === 1 || n === totalPages || (n >= page - 1 && n <= page + 1)) pages.push(n)
    else if (pages[pages.length - 1] !== '…') pages.push('…')
  }
  return (
    <div className="flex items-center justify-between gap-4 border-t border-gray-100 px-4 py-3 text-xs text-gray-500">
      <span className="tabular-nums">
        {start}–{end} of {total}
      </span>
      <div className="flex items-center gap-1">
        <button
          onClick={() => onPage(page - 1)}
          disabled={page === 1}
          className={cn(TAP_MD, 'rounded border border-gray-300 px-2 py-1 hover:bg-gray-50 disabled:pointer-events-none disabled:opacity-40')}
        >
          ← Prev
        </button>
        {pages.map((n, i) =>
          n === '…' ? (
            <span key={`e-${i}`} className="px-1 text-gray-400">
              …
            </span>
          ) : (
            <button
              key={n}
              onClick={() => onPage(n as number)}
              className={cn(
                TAP_MD,
                'rounded border px-2 py-1 tabular-nums',
                n === page
                  ? 'border-sky-500 bg-sky-50 font-medium text-sky-700'
                  : 'border-gray-300 hover:bg-gray-50',
              )}
            >
              {n}
            </button>
          ),
        )}
        <button
          onClick={() => onPage(page + 1)}
          disabled={page === totalPages}
          className={cn(TAP_MD, 'rounded border border-gray-300 px-2 py-1 hover:bg-gray-50 disabled:pointer-events-none disabled:opacity-40')}
        >
          Next →
        </button>
      </div>
    </div>
  )
}

// ── Table view ──────────────────────────────────────────────────────────────
function TableView({
  rows,
  padY,
  padYHead,
  selectable,
  selectedIds,
  pageIds,
  onToggleRow,
  onTogglePage,
  onReassignOne,
  sortDir,
  onToggleSort,
}: {
  rows: MisfiledRow[]
  padY: string
  padYHead: string
  selectable: boolean
  selectedIds: Set<string>
  pageIds: string[]
  onToggleRow: (id: string) => void
  onTogglePage: (ids: string[], checked: boolean) => void
  onReassignOne: (id: string) => void
  sortDir: 'asc' | 'desc'
  onToggleSort: () => void
}) {
  const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id))
  const somePageSelected = pageIds.some((id) => selectedIds.has(id))
  const headCls = `${padYHead} px-4 text-left text-xs font-semibold uppercase tracking-wide text-gray-500`
  return (
    <Table>
      <TableHeader>
        <TableRow className="bg-gray-50 hover:bg-gray-50">
          {selectable && (
            <TableHead className={`${padYHead} w-10 px-4`}>
              {/* A real 44x44 box, not TAP_SLOP_MD. The slop was measured here and
                  reaches only 32-37px: every row paints its own 44px square and the
                  neighbours take the contested pixels back, so only the last row of
                  the table (no neighbour below) ever gets the full 44. Same answer as
                  DarDashboardTable's w-8 column — the cell grows 40px -> 44px on a
                  phone and reverts at md. */}
              <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
                {/* tap-ok: native checkbox — the wrapping <label> above is the 44x44 box and forwards the tap */}
                <input
                  type="checkbox"
                  aria-label="Select all on this page"
                  className="h-4 w-4 rounded border-gray-300"
                  checked={allPageSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = !allPageSelected && somePageSelected
                  }}
                  onChange={(e) => onTogglePage(pageIds, e.target.checked)}
                />
              </label>
            </TableHead>
          )}
          <TableHead
            className={`${headCls} sticky left-0 z-20 bg-gray-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.12)]`}
          >
            Guard
          </TableHead>
          <TableHead className={headCls}>Current detachment</TableHead>
          <TableHead className={headCls} aria-sort={sortDir === 'desc' ? 'descending' : 'ascending'}>
            <button
              type="button"
              onClick={onToggleSort}
              title="Sort by recent sound-off count"
              className={cn(TAP_MD, 'inline-flex items-center gap-1 uppercase tracking-wide hover:text-gray-700')}
            >
              Files to
              {sortDir === 'desc' ? <ArrowDown size={12} /> : <ArrowUp size={12} />}
            </button>
          </TableHead>
          <TableHead className={headCls}>Last filed</TableHead>
          {selectable && <TableHead className={`${headCls} text-right`}>Action</TableHead>}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id} className="group border-l-2 border-l-amber-400 hover:bg-gray-50">
            {selectable && (
              <TableCell className={`${padY} w-10 px-4`}>
                {/* A real 44x44 box, not TAP_SLOP_MD — measured 32-37px. See the header cell above. */}
                <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
                  {/* tap-ok: native checkbox — the wrapping <label> above is the 44x44 box and forwards the tap */}
                  <input
                    type="checkbox"
                    aria-label={`Select ${row.name}`}
                    className="h-4 w-4 rounded border-gray-300"
                    checked={selectedIds.has(row.id)}
                    onChange={() => onToggleRow(row.id)}
                  />
                </label>
              </TableCell>
            )}
            {/* Guard — sticky on horizontal scroll */}
            <TableCell
              className={`${padY} sticky left-0 z-10 bg-white px-4 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.12)] group-hover:bg-gray-50`}
            >
              <a
                href={row.href}
                className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium leading-tight text-blue-700 hover:underline')}
              >
                {row.name}
              </a>
              {row.guardCode && <p className="mt-0.5 text-xs text-gray-400 tabular-nums">{row.guardCode}</p>}
            </TableCell>
            {/* Current detachment */}
            <TableCell className={`${padY} px-4 text-gray-600`}>{row.homeName}</TableCell>
            {/* Files to */}
            <TableCell className={`${padY} px-4`}>
              <div className="font-medium text-sky-700">{row.actualName}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <DriftBadge n={row.recentSoundoffs} />
                <ClientTag row={row} />
              </div>
            </TableCell>
            {/* Last filed */}
            <TableCell className={`${padY} whitespace-nowrap px-4 text-gray-600 tabular-nums`}>
              {fmtDate(row.lastFiled)}
            </TableCell>
            {selectable && (
              <TableCell className={`${padY} px-4 text-right`}>
                <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={() => onReassignOne(row.id)}>
                  Reassign →
                </Button>
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

// ── Cards view ──────────────────────────────────────────────────────────────
function CardsView({
  rows,
  cols,
  selectable,
  selectedIds,
  onToggleRow,
  onReassignOne,
}: {
  rows: MisfiledRow[]
  cols: 1 | 2 | 3
  selectable: boolean
  selectedIds: Set<string>
  onToggleRow: (id: string) => void
  onReassignOne: (id: string) => void
}) {
  return (
    <div className={`grid grid-cols-1 ${CARD_GRID_CLASS[cols]} items-start gap-3`}>
      {rows.map((row) => (
        <Card key={row.id} className="gap-0 overflow-hidden border-l-2 border-l-amber-400 py-0">
          <CardContent className="space-y-3 p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2">
                {selectable && (
                  // Real 44x44 <label> box, not a hit slop — the glyph sits at the
                  // TOP of the card (mt-1), so a centred slop would poke past the
                  // card and steal taps from the row above (tap-target.ts trap 3).
                  <label
                    htmlFor={`misfiled-select-${row.id}`}
                    className={cn(TAP_ICON_MD, 'flex shrink-0 items-start justify-center pt-1')}
                  >
                    {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
                    <input
                      id={`misfiled-select-${row.id}`}
                      type="checkbox"
                      aria-label={`Select ${row.name}`}
                      className="h-4 w-4 rounded border-gray-300"
                      checked={selectedIds.has(row.id)}
                      onChange={() => onToggleRow(row.id)}
                    />
                  </label>
                )}
                <span className="min-w-0">
                  <a href={row.href} className={cn(TAP_MD, 'block truncate font-semibold text-blue-700 hover:underline')}>
                    {row.name}
                  </a>
                  {row.guardCode && <span className="text-xs text-gray-400 tabular-nums">{row.guardCode}</span>}
                </span>
              </div>
              <ClientTag row={row} />
            </div>

            {/* home → actual route */}
            <div className="flex flex-wrap items-center gap-1.5 text-sm">
              <span className="text-gray-600">{row.homeName}</span>
              <ArrowRight size={12} className="shrink-0 text-gray-400" />
              <span className="font-medium text-sky-700">{row.actualName}</span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <DriftBadge n={row.recentSoundoffs} />
              <span className="text-xs text-gray-400">Last filed {fmtDate(row.lastFiled)}</span>
            </div>

            {selectable && (
              <div className="border-t border-gray-100 pt-2">
                <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={() => onReassignOne(row.id)}>
                  Reassign →
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

// ── Main ────────────────────────────────────────────────────────────────────
export default function MisfiledReassignList({
  title,
  subtitle,
  rows,
  filename,
  perPage = 25,
  canReassign,
}: Props) {
  const safeRefresh = useSafeRefresh()
  // Undo runs through one runner: fixed failure texts + one safe refresh, and the closed-store refusal offers "Undo without a store" (a confirm).
  const { runUndo, dialog: undoDialog } = useBulkUndoRunner({
    breadcrumbKey: 'anomalies-misfiled:undo',
    undo: undoReassignMisfiled,
    undoWithoutStore: undoReassignMisfiledWithoutStore,
    successText: 'Reassignment undone',
    rejectedText: 'Undo failed — check your connection and try again. The reassignment may already be undone.',
    refresh: () => { void safeRefresh() },
    safeRefresh,
  })
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [dialogIds, setDialogIds] = useState<string[] | null>(null)
  // The effective selection is `picked ∩ rows` at render: a repaint (a skip, a delete of nothing,
  // another admin's change) can remove rows the user ticked, and the count and the action must follow.
  const selected = useMemo(() => new Set(rows.filter((r) => picked.has(r.id)).map((r) => r.id)), [rows, picked])
  const [view, setView] = useTableView('misfiled-guards-view')
  const [cols, setCols] = useCardColumns('misfiled-guards:cols')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [page, setPage] = useState(1)
  const { tableDensity } = useDisplayPrefs()
  const padYHead = densityPadY(tableDensity, 'py-2.5')
  const padY = densityPadY(tableDensity, 'py-3')

  const sorted = useMemo(() => {
    const copy = [...rows]
    copy.sort((a, b) =>
      sortDir === 'desc' ? b.recentSoundoffs - a.recentSoundoffs : a.recentSoundoffs - b.recentSoundoffs,
    )
    return copy
  }, [rows, sortDir])

  const total = sorted.length
  const totalPages = Math.max(1, Math.ceil(total / perPage))
  const safePage = Math.min(page, totalPages)
  const pageRows = sorted.slice((safePage - 1) * perPage, safePage * perPage)
  const pageIds = pageRows.map((r) => r.id)
  const selectedCount = selected.size

  function toggleRow(id: string) {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function togglePage(ids: string[], checked: boolean) {
    setPicked((prev) => {
      const next = new Set(prev)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }
  function selectAll() {
    setPicked(new Set(rows.map((r) => r.id)))
  }
  function clearSel() {
    setPicked(new Set())
  }
  function toggleSort() {
    setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
    setPage(1)
  }

  async function onApplied(r: Extract<BulkResult, { ok: true }>) {
    const warnCount = r.warnings?.length ?? 0
    const undoAction = r.undo
      ? {
          label: 'Undo',
          onClick: () => runUndo(r.undo!.token),
        }
      : undefined
    if (warnCount > 0) {
      toast.warning(`${warnCount} guard${warnCount === 1 ? '' : 's'} may not have moved`, {
        description: `${r.applied ?? 0} reassigned. An assignment order was filed but ${
          warnCount === 1 ? 'that guard’s' : 'those guards’'
        } home did not change — open the dialog list to review. Undo removes the created orders.`,
        duration: 14000,
        action: undoAction,
      })
    } else if (r.undo) {
      toast.success(r.undo.label ?? `Reassigned ${r.applied ?? 0}`, { duration: 12000, action: undoAction })
    } else if ((r.applied ?? 0) === 0) {
      toast.message('No guards were reassigned', {
        description: r.skipped ? `${r.skipped.length} skipped` : undefined,
      })
    }
    clearSel()
    // The action revalidates nothing (a failed RPC group's committed siblings included), so repaint through THIS (persistent) list's safe refresh:
    // the dialog may be closed before the probe answers. Awaited so the dialog stays busy until the refreshed rows land.
    await safeRefresh()
  }

  return (
    <div className={`${WIDE_PAGE} space-y-6 py-6`}>
      {/* Header */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold text-gray-900">{title}</h1>
          <div className="flex flex-wrap items-center gap-2">
            {subtitle && <p className="text-sm text-gray-500">{subtitle}</p>}
            {total > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-700 ring-1 ring-amber-200">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden />
                Needs review
              </span>
            )}
          </div>
        </div>
        {total > 0 && <ListExportMenu label={title} csv={{ filename, rows: sorted, columns: CSV_COLUMNS }} />}
      </header>

      {/* Banner */}
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        These guards keep filing sound-offs at a store <strong>other than their home assignment</strong>, so their
        duty is invisible to whoever monitors that store&rsquo;s home roster.{' '}
        {canReassign
          ? 'Tick the ones genuinely transferred and reassign their home to the store they actually cover, or click a name to open their profile. Leave temporary-cover guards as-is.'
          : 'Click a name to open their profile and move them to the store they actually cover.'}
      </div>

      {/* Toolbar: selection (left) + view controls (right) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {canReassign && (
            <>
              <span className="text-sm font-medium text-gray-700">
                {selectedCount > 0
                  ? `${selectedCount} selected`
                  : `${total} guard${total === 1 ? '' : 's'} filing at the wrong store`}
              </span>
              <Button
                type="button"
                size="sm"
                className={TAP_MD}
                disabled={selectedCount === 0}
                onClick={() => setDialogIds([...selected])}
              >
                Reassign to actual store →
              </Button>
              {selectedCount > 0 && (
                <Button type="button" size="sm" variant="ghost" className={TAP_MD} onClick={clearSel}>
                  Clear
                </Button>
              )}
              <span className="mx-1 hidden h-4 w-px bg-gray-200 sm:inline-block" aria-hidden />
              <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={selectAll}>
                Select all ({total})
              </Button>
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          {view === 'cards' && <CardColumnsControl value={cols} onChange={setCols} />}
          <ViewToggle view={view} onChange={setView} />
        </div>
      </div>

      {/* Content */}
      {total === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-6 py-10 text-center">
          <Inbox className="text-emerald-300" size={32} />
          <p className="text-sm font-medium text-emerald-700">No misfiled guards — all clear.</p>
        </div>
      ) : view === 'table' ? (
        <div className="overflow-hidden rounded-lg border border-gray-200 bg-white">
          <TableView
            rows={pageRows}
            padY={padY}
            padYHead={padYHead}
            selectable={canReassign}
            selectedIds={selected}
            pageIds={pageIds}
            onToggleRow={toggleRow}
            onTogglePage={togglePage}
            onReassignOne={(id) => setDialogIds([id])}
            sortDir={sortDir}
            onToggleSort={toggleSort}
          />
          <Pagination page={safePage} pageSize={perPage} total={total} onPage={setPage} />
        </div>
      ) : (
        <div className="space-y-3">
          <CardsView
            rows={pageRows}
            cols={cols}
            selectable={canReassign}
            selectedIds={selected}
            onToggleRow={toggleRow}
            onReassignOne={(id) => setDialogIds([id])}
          />
          <Pagination page={safePage} pageSize={perPage} total={total} onPage={setPage} />
        </div>
      )}

      {undoDialog}

      {dialogIds && (
        <ReassignMisfiledDialog
          open={dialogIds !== null}
          guardIds={dialogIds}
          onApplied={onApplied}
          onRefused={() => { void safeRefresh() }}
          onCancel={() => setDialogIds(null)}
        />
      )}
    </div>
  )
}
