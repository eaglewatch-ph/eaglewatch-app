// app/dashboard/admin/human-resources/experience/ExperienceTables.tsx
'use client'
import Link from 'next/link'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { Download } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { cn } from '@/lib/utils'
// `TAP_LG` — the page's own layout switch (see ExperienceCharts.tsx).
// `TAP_MD` is for the two cells that live inside ResponsiveTable — see
// NAME_CELL_LINK below.
import { TAP_LG, TAP_MD } from '@/lib/ui/tap-target'
import { exitReasonLabel, exitSubReasonLabel } from '@/lib/experience/constants'
import type { GainedRow } from '@/lib/experience/types'
import type { LostRowWithReturn } from './export-columns'

const PER_PAGE = 25
const EXPORT_BASE = '/dashboard/admin/human-resources/experience/export'
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

function usePager(pageKey: string) {
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  return (page: number) => {
    const next = new URLSearchParams(params?.toString() ?? '')
    next.set(pageKey, String(page))
    router.replace(`${pathname}?${next.toString()}`)
  }
}

/**
 * Export link that forwards the current filter params (scope/detachment/period)
 * plus a `type` discriminator. Own component (not ExportCsvButton) because that
 * shared button always appends `?${qs}` and can't carry an extra static param.
 */
function ExportLink({ type, label }: { type: 'gained' | 'lost'; label: string }) {
  const params = useSearchParams()
  const qs = new URLSearchParams(params?.toString() ?? '')
  qs.set('type', type)
  return (
    <a href={`${EXPORT_BASE}?${qs.toString()}`} download
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50',
        TAP_LG,
      )}>
      <Download className="size-3.5" aria-hidden />{label}
    </a>
  )
}

function PagerFooter({
  page, total, onPage,
}: { page: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / PER_PAGE))
  return (
    <div className="flex items-center justify-between px-1 pt-2 text-sm text-gray-600">
      <span>{total} total</span>
      <span className="flex items-center gap-2">
        <button disabled={page <= 1} onClick={() => onPage(page - 1)}
          className={cn('inline-flex items-center rounded border px-3 py-1 disabled:opacity-40', TAP_LG)}>Prev</button>
        <span>Page {page} / {pages}</span>
        <button disabled={page >= pages} onClick={() => onPage(page + 1)}
          className={cn('inline-flex items-center rounded border px-3 py-1 disabled:opacity-40', TAP_LG)}>Next</button>
      </span>
    </div>
  )
}

// `TAP_MD`, not the `TAP_LG` the rest of this file uses — and the difference
// is real, not sloppiness. These two cells render INSIDE `ResponsiveTable`,
// whose own switch is `md` (`md:hidden` card list paired with `hidden
// md:block` table). Below `md` the guard's name IS the card's primary target;
// from `md` up it is a cell in a dense table that must not grow.
const NAME_CELL_LINK = cn('inline-flex items-center text-blue-600 hover:underline', TAP_MD)

const gainedColumns: RTColumn<GainedRow>[] = [
  { id: 'name', label: 'Name', card: 'primary', render: r => <Link href={profileHref(r.id)} className={NAME_CELL_LINK}>{r.name}</Link> },
  { id: 'code', label: 'Code', render: r => r.code ?? '—' },
  { id: 'hireDate', label: 'Hire date', render: r => r.hireDate },
  { id: 'type', label: 'Type', render: r => (
    <span className={r.isRehire ? 'rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800' : 'rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-700'}>
      {r.isRehire ? 'Rehire' : 'New hire'}
    </span>
  ) },
  { id: 'detachment', label: 'Detachment', render: r => r.detachment },
  { id: 'ewYears', label: 'EW yrs', align: 'right', render: r => r.ewYears.toFixed(1) },
  { id: 'outsideYears', label: 'Outside yrs', align: 'right', render: r => r.outsideYears.toFixed(1) },
  { id: 'totalYears', label: 'Total yrs', align: 'right', render: r => <span className="font-semibold">{r.totalYears.toFixed(1)}</span> },
]

const lostColumns: RTColumn<LostRowWithReturn>[] = [
  { id: 'name', label: 'Name', card: 'primary', render: r => <Link href={profileHref(r.id)} className={NAME_CELL_LINK}>{r.name}</Link> },
  { id: 'code', label: 'Code', render: r => r.code ?? '—' },
  { id: 'exitDate', label: 'Exit date', render: r => r.exitDate },
  { id: 'reason', label: 'Reason', render: r => exitReasonLabel(r.reason) },
  // '—' = not captured (field ships 2026-08; historical exits predate it, and
  // recent ones may still be pending the exit interview).
  { id: 'subReason', label: 'Sub-reason', render: r => r.subReason ? exitSubReasonLabel(r.subReason) : <span className="text-gray-400">—</span> },
  { id: 'detachment', label: 'Last detachment', render: r => r.detachment },
  // null tenure = closing stint has no recorded start date (unknown, not 0).
  { id: 'tenureAtExit', label: 'Tenure at exit', align: 'right', render: r => r.tenureAtExitYears == null ? '—' : `${r.tenureAtExitYears.toFixed(1)} yrs` },
  // Red only when years were actually lost — a red-bold 0.0 reads as noise.
  { id: 'totalYearsLost', label: 'Total yrs lost', align: 'right', render: r => (
    <span className={r.totalYearsLost > 0 ? 'font-semibold text-red-600' : 'font-semibold text-gray-500'}>
      {r.totalYearsLost.toFixed(1)}
    </span>
  ) },
  // Mirrors the CSV's two return columns in one cell. "Too recent", not "No",
  // while the exit's 183-day observation window is still open (the boomerang
  // KPI's censoring rule); the return date doubles as the "yes". null = a
  // back-out (never started — a later stint is a first hire, not a return).
  { id: 'returned', label: 'Returned ≤6 mo', render: r => (
    r.returnInfo == null
      ? <span className="text-xs text-gray-400">—</span>
      : r.returnInfo.returned
        ? (
          <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-xs text-emerald-800">
            {r.returnInfo.returnDate}
          </span>
        )
        : r.returnInfo.matured
          ? <span className="text-xs text-gray-500">No</span>
          : <span className="text-xs text-gray-400">Too recent</span>
  ) },
]

/** One "<filter> only · clear" chip on the Lost table heading. */
function FilterChip({ label, clearHref }: { label: string; clearHref: string }) {
  return (
    <>
      {' '}
      <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">
        {label} only
      </span>
      {' '}
      {/* Both chips can render at once, so a bare "clear" would give two links
          the same accessible name (WCAG 2.4.4) — the aria-label names which
          filter each one drops. */}
      <Link href={clearHref} aria-label={`Clear ${label} filter`}
        className={cn('inline-flex items-center text-xs font-normal text-blue-600 hover:underline', TAP_LG)}>
        clear
      </Link>
    </>
  )
}

export function ExperienceTables({
  gained, lost, gainedPage, lostPage, lostReasonLabel, clearReasonHref, lostTenureLabel, clearTenureHref,
  lostReturnedLabel, clearReturnedHref, lostSubReasonLabel, clearSubReasonHref,
}: {
  gained: GainedRow[]
  lost: LostRowWithReturn[]
  gainedPage: number
  lostPage: number
  /** Set when the Lost table is narrowed by `?reason=` (chart drill-down) —
   *  without it the row count silently disagrees with the Lost KPI. */
  lostReasonLabel: string | null
  clearReasonHref: string
  /** Set when the Lost table is narrowed by `?tenure=` (the "Early exits" KPI
   *  tile). Composes with the reason filter — both chips can show at once. */
  lostTenureLabel: string | null
  clearTenureHref: string
  /** Set when the Lost table is narrowed by `?returned=` (the "Boomerang
   *  rate" KPI tile). Composes with both filters above. */
  lostReturnedLabel: string | null
  clearReturnedHref: string
  /** Set when the Lost table is narrowed by `?subreason=` (the "Why they
   *  left" breakdown). Composes with all three filters above. */
  lostSubReasonLabel: string | null
  clearSubReasonHref: string
}) {
  const setGainedPage = usePager('gained_page')
  const setLostPage = usePager('lost_page')
  const gainedSlice = gained.slice((gainedPage - 1) * PER_PAGE, gainedPage * PER_PAGE)
  const lostSlice = lost.slice((lostPage - 1) * PER_PAGE, lostPage * PER_PAGE)
  // Names the active drill-downs rather than the generic "no guards lost" —
  // with three composable filters, an empty table has to say which ones bit.
  const lostFilters = [lostReasonLabel, lostSubReasonLabel, lostTenureLabel, lostReturnedLabel].filter((s): s is string => Boolean(s))

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <div className="rounded-lg border bg-white p-4">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-gray-800">Gained ({gained.length})</h2>
          <ExportLink type="gained" label="Export gained" />
        </div>
        <ResponsiveTable columns={gainedColumns} rows={gainedSlice} rowKey={(r) => r.id}
          emptyState={<p className="text-sm text-gray-400 py-6 text-center">No guards gained in this window.</p>} />
        <PagerFooter page={gainedPage} total={gained.length} onPage={setGainedPage} />
      </div>

      <div className="rounded-lg border bg-white p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-800">
            Lost ({lost.length})
            {lostReasonLabel && <FilterChip label={lostReasonLabel} clearHref={clearReasonHref} />}
            {lostSubReasonLabel && <FilterChip label={lostSubReasonLabel} clearHref={clearSubReasonHref} />}
            {lostTenureLabel && <FilterChip label={lostTenureLabel} clearHref={clearTenureHref} />}
            {lostReturnedLabel && <FilterChip label={lostReturnedLabel} clearHref={clearReturnedHref} />}
          </h2>
          <ExportLink type="lost" label="Export lost" />
        </div>
        <ResponsiveTable columns={lostColumns} rows={lostSlice} rowKey={(r) => r.id}
          emptyState={<p className="text-sm text-gray-400 py-6 text-center">
            {lostFilters.length
              ? `No exits in this window match ${lostFilters.join(' + ')}.`
              : 'No guards lost in this window.'}
          </p>} />
        <PagerFooter page={lostPage} total={lost.length} onPage={setLostPage} />
      </div>
    </div>
  )
}
