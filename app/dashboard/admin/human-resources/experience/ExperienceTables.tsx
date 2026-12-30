// app/dashboard/admin/human-resources/experience/ExperienceTables.tsx
'use client'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { Download } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
// `TAP_LG` — the page's own layout switch (see ExperienceCharts.tsx).
// `TAP_MD` is for the name cell that lives inside ResponsiveTable — see
// NAME_CELL_LINK below.
import { TAP_LG, TAP_MD } from '@/lib/ui/tap-target'
import { exitReasonLabel, exitSubReasonLabel } from '@/lib/experience/constants'
import type { GainedRow } from '@/lib/experience/types'
import type { LostRowWithReturn } from './export-columns'

const PER_PAGE = 25
const EXPORT_BASE = '/dashboard/admin/human-resources/experience/export'
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

type PageKey = 'gained_page' | 'lost_page'
/** A page turn made with a table's own pager, and the query it wrote. */
type Turn = { key: PageKey; at: string }

function usePager(pageKey: PageKey, onTurn: (turn: Turn) => void) {
  const { writeParams } = useUrlParams()
  // `writeParams` replaces with no scroll: the table's own `page` prop takes the reader back to the top of THAT list.
  return (page: number) => writeParams(sp => {
    sp.set(pageKey, String(page))
    onTurn({ key: pageKey, at: sp.toString() })
  })
}

/**
 * Export link that forwards the current filter params (scope/detachment/period)
 * plus a `type` discriminator. Own component (not ExportCsvButton) because that
 * shared button always appends `?${qs}` and can't carry an extra static param.
 */
function ExportLink({ type, label }: { type: 'gained' | 'lost'; label: string }) {
  const params = useSearchParams()
  const { readParams } = useUrlParams()
  const hrefFor = (current: string) => {
    const qs = new URLSearchParams(current)
    qs.set('type', type)
    return `${EXPORT_BASE}?${qs.toString()}`
  }

  // The committed URL lags a just-picked filter, so the followed href is set at click time.
  // Every click: React leaves an href alone while its prop is unchanged.
  function followLatestFilters(e: React.MouseEvent<HTMLAnchorElement>) {
    e.currentTarget.href = hrefFor(readParams().toString())
  }

  return (
    <Button asChild variant="outline" className={TAP_LG}>
      {/* tap-ok: <Button asChild> merges TAP_LG onto this <a> via Radix Slot */}
      <a href={hrefFor(params?.toString() ?? '')} onClick={followLatestFilters} download><Download aria-hidden="true" />{label}</a>
    </Button>
  )
}

function PagerFooter({
  page, pages, total, onPage,
}: { page: number; pages: number; total: number; onPage: (p: number) => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-3 text-sm text-muted-foreground">
      <span>{total} total</span>
      <span className="flex items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => onPage(page - 1)} className={TAP_LG}>Prev</Button>
        <span>Page {page} / {pages}</span>
        <Button type="button" size="sm" variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)} className={TAP_LG}>Next</Button>
      </span>
    </div>
  )
}

/** A stale link past the end shows the last page, never "nothing here" under a non-zero heading. */
function pageOf<T>(rows: T[], wanted: number) {
  const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE))
  const page = Math.min(Math.max(1, wanted), pages)
  return { page, pages, slice: rows.slice((page - 1) * PER_PAGE, page * PER_PAGE) }
}

// `TAP_MD`, not the `TAP_LG` the rest of this file uses — and the difference
// is real, not sloppiness. This cell renders INSIDE `ResponsiveTable`, whose
// own switch is `md` (`md:hidden` card list paired with `hidden md:block`
// table). Below `md` the guard's name IS the card's primary target; from `md`
// up it is a cell in a dense table that must not grow.
const NAME_CELL_LINK = cn(TAP_MD, 'inline-flex min-w-0 items-center break-words font-medium text-link hover:underline md:inline')

const nameColumn = <T extends { id: string; name: string }>(): RTColumn<T> => ({
  id: 'name', label: 'Name', card: 'name', thClassName: 'min-w-44',
  render: r => <Link href={profileHref(r.id)} className={NAME_CELL_LINK}>{r.name}</Link>,
})

const codeColumn = <T extends { code: string | null }>(): RTColumn<T> => ({
  id: 'code', label: 'Code', card: 'code', tdClassName: 'whitespace-nowrap', render: r => r.code ?? '—', cardRender: r => r.code,
})

const muted = (text: string) => <span className="text-muted-foreground">{text}</span>

const gainedColumns: RTColumn<GainedRow>[] = [
  nameColumn<GainedRow>(),
  codeColumn<GainedRow>(),
  {
    id: 'hireDate', label: 'Hire date', card: 'fact',
    render: r => <PhtDate ymd={r.hireDate} className="tabular-nums" />,
    cardRender: r => <>Hired <PhtDate ymd={r.hireDate} /> · {r.totalYears.toFixed(1)} yrs total</>,
  },
  { id: 'type', label: 'Type', card: 'chip', render: r => <StatusChip tone={r.isRehire ? 'info' : 'neutral'} className="whitespace-nowrap">{r.isRehire ? 'Rehire' : 'New hire'}</StatusChip> },
  { id: 'detachment', label: 'Detachment', render: r => <span className="break-words">{r.detachment}</span> },
  { id: 'ewYears', label: 'EW yrs', align: 'right', render: r => r.ewYears.toFixed(1) },
  { id: 'outsideYears', label: 'Outside yrs', align: 'right', render: r => r.outsideYears.toFixed(1) },
  // cardLabel '': the card's fact line already says it.
  { id: 'totalYears', label: 'Total yrs', cardLabel: '', align: 'right', render: r => <span className="font-semibold">{r.totalYears.toFixed(1)}</span> },
]

const returnedDate = (r: LostRowWithReturn) => <PhtDate ymd={r.returnInfo?.returnDate ?? ''} />

// Mirrors the CSV's two return columns in one cell. "Too recent", not "No",
// while the exit's 183-day observation window is still open (the boomerang
// KPI's censoring rule); the return date doubles as the "yes". null = a
// back-out (never started — a later stint is a first hire, not a return).
function returnedCell(r: LostRowWithReturn) {
  if (r.returnInfo == null) return muted('—')
  if (r.returnInfo.returned) return <StatusChip tone="success" className="whitespace-nowrap">{returnedDate(r)}</StatusChip>
  return muted(r.returnInfo.matured ? 'No' : 'Too recent')
}

const lostColumns: RTColumn<LostRowWithReturn>[] = [
  nameColumn<LostRowWithReturn>(),
  codeColumn<LostRowWithReturn>(),
  {
    id: 'exitDate', label: 'Exit date', card: 'fact',
    render: r => <PhtDate ymd={r.exitDate} className="tabular-nums" />,
    cardRender: r => <>{exitReasonLabel(r.reason)} on <PhtDate ymd={r.exitDate} /></>,
  },
  // cardLabel '': the card's fact line already says the reason.
  { id: 'reason', label: 'Reason', cardLabel: '', render: r => exitReasonLabel(r.reason) },
  // '—' = not captured (field ships 2026-08; historical exits predate it, and
  // recent ones may still be pending the exit interview).
  { id: 'subReason', label: 'Sub-reason', render: r => r.subReason ? exitSubReasonLabel(r.subReason) : muted('—') },
  { id: 'detachment', label: 'Last detachment', render: r => <span className="break-words">{r.detachment}</span> },
  // null tenure = closing stint has no recorded start date (unknown, not 0).
  { id: 'tenureAtExit', label: 'Tenure at exit', align: 'right', render: r => r.tenureAtExitYears == null ? '—' : `${r.tenureAtExitYears.toFixed(1)} yrs` },
  // Red only when years were actually lost — a red-bold 0.0 reads as noise.
  { id: 'totalYearsLost', label: 'Total yrs lost', align: 'right', render: r => (
    <span className={cn('font-semibold', r.totalYearsLost > 0 ? 'text-danger-fg' : 'text-muted-foreground')}>
      {r.totalYearsLost.toFixed(1)}
    </span>
  ) },
  // On a phone a return is a chip on the card's front, so its Details row drops out.
  { id: 'returned', label: 'Returned ≤6 mo', hideWhenEmpty: true, render: returnedCell, cardRender: r => r.returnInfo?.returned ? null : returnedCell(r) },
  {
    id: 'returnedChip', label: 'Returned', card: 'chip', tableHidden: true,
    render: r => r.returnInfo?.returned ? <StatusChip tone="success">Returned {returnedDate(r)}</StatusChip> : null,
  },
]

/** One "<filter> only · clear" chip on the Lost table heading. */
function FilterChip({ label, clearHref, param }: {
  label: string
  clearHref: string
  param: 'reason' | 'subreason' | 'tenure' | 'returned'
}) {
  const { writeParams } = useUrlParams()
  // `clearHref` is built from the params on screen, which lag a just-picked filter. A plain click clears from the
  // latest ones instead; modifier clicks never reach `onNavigate`, so open-in-new-tab still follows the href.
  function clearFromLatest(e: { preventDefault: () => void }) {
    e.preventDefault()
    // `gained_page` stays: a Lost filter does not change the Gained rows.
    writeParams(sp => {
      sp.delete(param)
      sp.delete('lost_page')
    }, { push: true })
  }

  return (
    <>
      {' '}
      <StatusChip tone="neutral">{label} only</StatusChip>
      {' '}
      {/* Both chips can render at once, so a bare "clear" would give two links
          the same accessible name (WCAG 2.4.4) — the aria-label names which
          filter each one drops. */}
      <Link href={clearHref} onNavigate={clearFromLatest} aria-label={`Clear ${label} filter`}
        className={cn('inline-flex items-center text-xs font-normal text-link hover:underline', TAP_LG)}>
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
  const query = useSearchParams()?.toString() ?? ''
  /** Only the last pager turn may move the window; Back/Forward forgets it. */
  const [turned, setTurned] = useState<Turn | null>(null)
  useEffect(() => {
    const forget = () => setTurned(null)
    window.addEventListener('popstate', forget)
    return () => window.removeEventListener('popstate', forget)
  }, [])
  const holdScreen = (key: PageKey) => !(turned?.key === key && turned.at === query)
  const setGainedPage = usePager('gained_page', setTurned)
  const setLostPage = usePager('lost_page', setTurned)
  const gainedView = pageOf(gained, gainedPage)
  const lostView = pageOf(lost, lostPage)
  // Names the active drill-downs rather than the generic "no guards lost" —
  // with three composable filters, an empty table has to say which ones bit.
  const lostFilters = [lostReasonLabel, lostSubReasonLabel, lostTenureLabel, lostReturnedLabel].filter((s): s is string => Boolean(s))

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <Panel className="min-w-0" title={`Gained (${gained.length})`} actions={<ExportLink type="gained" label="Export gained" />}>
        <ResponsiveTable columns={gainedColumns} rows={gainedView.slice} page={gainedView.page} holdScreen={holdScreen('gained_page')} rowKey={(r) => r.id} cardVariant="list" tableMinWidth="900px"
          emptyState={<EmptyState kind="nothing-yet" message="No guards gained in this window." />} />
        <PagerFooter page={gainedView.page} pages={gainedView.pages} total={gained.length} onPage={setGainedPage} />
      </Panel>

      <Panel
        className="min-w-0"
        title={<>
          Lost ({lost.length})
          {lostReasonLabel && <FilterChip label={lostReasonLabel} clearHref={clearReasonHref} param="reason" />}
          {lostSubReasonLabel && <FilterChip label={lostSubReasonLabel} clearHref={clearSubReasonHref} param="subreason" />}
          {lostTenureLabel && <FilterChip label={lostTenureLabel} clearHref={clearTenureHref} param="tenure" />}
          {lostReturnedLabel && <FilterChip label={lostReturnedLabel} clearHref={clearReturnedHref} param="returned" />}
        </>}
        actions={<ExportLink type="lost" label="Export lost" />}
      >
        <ResponsiveTable columns={lostColumns} rows={lostView.slice} page={lostView.page} holdScreen={holdScreen('lost_page')} rowKey={(r) => r.id} cardVariant="list" tableMinWidth="1100px"
          emptyState={<EmptyState kind="nothing-yet" message={lostFilters.length
            ? `No exits in this window match ${lostFilters.join(' + ')}.`
            : 'No guards lost in this window.'} />} />
        <PagerFooter page={lostView.page} pages={lostView.pages} total={lost.length} onPage={setLostPage} />
      </Panel>
    </div>
  )
}
