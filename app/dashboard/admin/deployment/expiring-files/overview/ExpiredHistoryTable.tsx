// app/dashboard/admin/deployment/expiring-files/overview/ExpiredHistoryTable.tsx
// 'use client' — the body of the "Expired documents — monthly history" card:
// the doc-type / Total / Change rows, the Total sparkline with its goal lines,
// the CSV export, the year chips and the document filter chips (All docs, License, NBI/Police/
// Barangay, Clinic docs, Neuro, Drug test — see lib/doc201/doc-filter-views).
//
// WHY THIS IS A CLIENT ISLAND (§3e item 11). The toggle changes which doc types
// are summed. It needs NO new data — `data` already carries every type's counts
// — so it is local state written back to `?hist=` with history.replaceState,
// exactly the idiom DueByMonthSection's `?cal=` toggle uses. A Link-based
// toggle would re-run every Overview loader for a decision the client can make
// instantly.
//
// ⚠️ The toggle has to move EVERYTHING or it lies: Total, Change, the
// sparkline, the CSV, and the goal lines. The Target rows are the exception —
// they are HIDDEN when the view is narrowed rather than re-scoped, because the
// owner set those numbers against the all-documents totals and comparing them
// to a narrowed Total would be a wrong number rendered confidently. Hiding
// is cheaper and honest.
//
// ⚠️ "Clinic docs" counts APE + Chest PA (DOC201_MEDICAL_KEYS) — the SAME set as
// DueByMonthSection's `?cal=med` "Medical only" chip, so the two controls agree
// on what they count. Neuro-Psych and Drug Test keep their own chips here. It is
// NOT DOC201_CLINIC_KEYS (the four-document clinic VISIT route the chase sheets
// and the planner use); that set is unchanged.
'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, ClipboardCopy, Lock } from 'lucide-react'
import { toast } from 'sonner'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import {
  DOC201_GRID_SHORT_LABELS, DOC201_GRID_FULL_LABELS, type Doc201GridKey,
} from '@/lib/doc201/expiry'
import {
  DOC201_OVERVIEW_DOC_ORDER, doc201FilterViewOption, type Doc201FilterView,
} from '@/lib/doc201/doc-filter-views'
import {
  DOC201_HISTORY_EXACT_FROM_MONTH, DOC201_MONTH_LIST_FROM, expiredHistoryYears, frozenMonthTitle, monthYearLabel, orderExpiredHistoryRows, parseExpiredHistoryYear,
  sliceExpiredHistory, sliceExpiredHistoryYear, type ExpiredHistoryData,
} from '@/lib/doc201/expired-history'
import {
  DOC201_TARGET_COPY, backlogTargetStatus, foldTargetAgainst,
  type BacklogTargetStatus, type Doc201BacklogTarget,
} from '@/lib/doc201/backlog-target'
import {
  buildExpiredHistoryCsvColumns, buildExpiredHistoryCsvRows, type ExpiredHistoryCsvRow,
} from '@/lib/doc201/expired-history-csv'
import { buildKpiSheetClipboardText, kpiSheetYear } from '@/lib/doc201/kpi-sheet-clipboard'
import { monthListHref } from '@/lib/doc201/month-list-href'
import RebuildMonthListButton from './RebuildMonthListButton'
import { DocFilterChips } from '@/components/doc201/DocFilterChips'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type ExpiredHistoryView = Doc201FilterView

/** Tailwind classes for the backlog goal line. */
const TARGET_LINE = { color: 'text-success-fg', dash: '3,2', swatch: 'bg-success-solid' }

/**
 * Compact "N now → target" meter for the expiring-soon goal.
 *
 * ⚠️ NOT a second line on the sparkline, which is what §3e item 1 first
 * proposed. Measured on prod: the backlog series runs 3,933→6,112 while the
 * ≤30-day wave is in the hundreds, and `TrendSparkline` folds every reference
 * into ONE min/max scale (deliberately — a line outside the box would read as
 * "already met"). Drawing the expiring target at 300 therefore dropped the
 * scale floor from ~3,900 to 300 and squeezed the entire backlog series into
 * the top third of a 32px box: y went 12.25→1.00 out of a 1..31 range. The
 * primary chart lost most of its resolution to a line measuring a different
 * population.
 *
 * A meter is also simply the right MARK for this number. The expiring target
 * has ONE measured value — today's ≤30d count — not a monthly series, so a
 * horizontal reference across someone else's time axis was never saying
 * anything about time anyway.
 */
function ExpiringMeter({ status }: { status: BacklogTargetStatus }) {
  const { latest, target, state } = status
  // Bar length is target/latest: full when met, shrinking as the wave grows
  // past target. Clamped so a huge overshoot still leaves a visible sliver.
  const pct = latest <= 0 ? 100 : Math.max(4, Math.min(100, (target.value / latest) * 100))
  const tone = state === 'met'
    ? { bar: 'bg-success-solid', text: 'text-success-fg' }
    : state === 'overdue'
      ? { bar: 'bg-destructive', text: 'text-danger-fg' }
      : { bar: 'bg-warning-icon', text: 'text-warning-fg' }
  return (
    <div className="flex flex-col items-end gap-0.5">
      <span className="text-xs text-muted-foreground whitespace-nowrap">{DOC201_TARGET_COPY.expiring.label}</span>
      <div
        className="h-1.5 w-24 overflow-hidden rounded bg-muted"
        role="progressbar"
        aria-valuenow={latest}
        aria-valuemin={0}
        aria-valuemax={Math.max(latest, target.value)}
        aria-label={`${latest} documents due within 30 days against a target of ${target.value}`}
      >
        <div className={`h-1.5 rounded ${tone.bar}`} style={{ width: `${pct}%` }} />
      </div>
      <span className={`text-xs font-medium tabular-nums whitespace-nowrap ${tone.text}`}>
        {latest.toLocaleString('en-PH')} now · target {target.value.toLocaleString('en-PH')}
      </span>
    </div>
  )
}

/** "Jan 2026" from "2026-01" — noon-UTC anchored, UTC-pinned (lint:tz idiom:
 *  a date-only value rendered in a client component must not depend on the
 *  runtime zone, or SSR and hydration disagree). */
function monthLabel(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'short', year: 'numeric', timeZone: 'UTC',
  })
}

function TargetRow({ status, colSpan, label }: {
  status: BacklogTargetStatus
  colSpan: number
  label: string
}) {
  return (
    <tr className="border-t">
      <td className="py-1.5 pr-3 font-medium text-foreground whitespace-nowrap">{label}</td>
      <td className="py-1.5 pl-3 text-left" colSpan={colSpan}>
        <span className="tabular-nums font-medium text-foreground">
          {status.target.value.toLocaleString('en-PH')}
        </span>{' '}
        <span className="text-muted-foreground">by {monthLabel(status.target.month)}</span>
        <span className="text-muted-foreground"> · </span>
        {status.state === 'met' ? (
          <span className="font-medium text-success-fg">
            met — {Math.abs(status.gap).toLocaleString('en-PH')} under target
          </span>
        ) : status.state === 'overdue' ? (
          <span className="font-medium text-danger-fg">
            missed by {status.gap.toLocaleString('en-PH')} as of {monthLabel(status.latestMonth)}
          </span>
        ) : (
          <span className="font-medium text-warning-fg">
            {status.gap.toLocaleString('en-PH')} still to clear
          </span>
        )}
      </td>
    </tr>
  )
}

export default function ExpiredHistoryTable({
  data,
  today,
  typeIdByKey,
  initialView,
  initialYear,
  initialYearExplicit = false,
  isScoped,
  companyTotals = null,
  target = null,
  expiringTarget = null,
  expiringByType = null,
  recordsHref = '',
  filename,
  label,
  scopeName = null,
  detachmentId = null,
  canEdit = false,
}: {
  data: ExpiredHistoryData
  today: string // YYYY-MM-DD
  typeIdByKey: Partial<Record<Doc201GridKey, string>>
  initialView: ExpiredHistoryView
  /** 'YYYY' from `?hy=`. Absent/invalid → the year of `today` (or the latest
   *  year in `data`). */
  initialYear?: string
  /** True when `initialYear` came from the URL (`?hy=`) rather than being the
   *  default the page resolved: the user chose it, so the KPI-sheet copy follows it. */
  initialYearExplicit?: boolean
  isScoped: boolean
  companyTotals?: number[] | null
  /** Company-wide backlog goal. Already nulled by the parent when scoped. */
  target?: Doc201BacklogTarget | null
  /** Company-wide expiring-soon goal. Already nulled by the parent when scoped. */
  expiringTarget?: Doc201BacklogTarget | null
  /** Documents due within 30 days, per doc type, as of today. Feeds the
   *  expiring goal line — from the existing `loadExpiringStrip`, never a new
   *  RPC. Null when the caller has no company-wide strip (the scoped
   *  detachment page). */
  expiringByType?: Partial<Record<Doc201GridKey, number>> | null
  recordsHref?: string
  filename: string
  /** Visible card title, names the export menu's ⋯ trigger. */
  label: string
  /** Detachment name when the table is scoped — the KPI-sheet copy button
   *  says whose figures it copies. */
  scopeName?: string | null
  /** The table's detachment scope (null = company-wide): carried onto the month-end list links so the list's count line equals the clicked cell. */
  detachmentId?: string | null
  /** May rebuild an unsaved month-end list (deployment section edit + admin tier); the action re-checks. */
  canEdit?: boolean
}) {
  const [view, setView] = useState<ExpiredHistoryView>(initialView)
  const years = expiredHistoryYears(data)
  const [year, setYear] = useState<string>(() => parseExpiredHistoryYear(initialYear, data, today))
  // The KPI-sheet copy follows the year the user CHOSE (a year chip, or ?hy= in
  // the URL). Until then the default chip only decides what is VIEWED; the copy
  // uses kpiSheetYear(today), which in January is the year just closed.
  const [yearChosen, setYearChosen] = useState<boolean>(() => initialYearExplicit && !!initialYear && years.includes(initialYear))
  const [kpiCopied, setKpiCopied] = useState(false)
  const kpiCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (kpiCopiedTimer.current) clearTimeout(kpiCopiedTimer.current) }, [])

  // Copies the KPI-sheet block (see buildKpiSheetClipboardText) built from the
  // FULL series, so the document chips never change it. The year is the one the
  // user explicitly chose (chip click or ?hy=); otherwise kpiSheetYear(today).
  const kpiYear = yearChosen && year ? year : String(kpiSheetYear(today))
  async function copyForKpiSheet() {
    try {
      await navigator.clipboard.writeText(buildKpiSheetClipboardText(data, kpiYear))
      setKpiCopied(true)
      if (kpiCopiedTimer.current) clearTimeout(kpiCopiedTimer.current)
      kpiCopiedTimer.current = setTimeout(() => setKpiCopied(false), 2000)
    } catch {
      toast.error('Copy failed — your browser may not allow clipboard access')
    }
  }

  // Every explicit chip click writes ?hy= — even the default year: in January
  // the default (new year) differs from the KPI-sheet year, so a reload or shared
  // link must keep the choice. replaceState (not router.push) — the data is
  // already on the client.
  function selectYear(y: string) {
    setYear(y)
    setYearChosen(true)
    const params = new URLSearchParams(window.location.search)
    params.set('hy', y)
    const qs = params.toString()
    window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname)
  }

  function selectView(v: ExpiredHistoryView) {
    setView(v)
    const params = new URLSearchParams(window.location.search)
    if (v === 'all') params.delete('hist')
    else params.set('hist', v)
    const qs = params.toString()
    window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname)
  }

  const viewOption = doc201FilterViewOption(view)
  const keys = viewOption.keys
  const narrowed = keys !== null
  // Rows follow the owner's display order (LESC first), in every view; the
  // CSV is built from the same `shown`, so it matches the screen.
  const narrowedFull = orderExpiredHistoryRows(sliceExpiredHistory(data, keys), DOC201_OVERVIEW_DOC_ORDER)
  // Then cut to the selected year. `priorTotal` keeps the first Change cell a
  // real delta (Dec → Jan) when the previous month exists in the full series.
  const shown = sliceExpiredHistoryYear(narrowedFull, year)

  // Targets were set against the ALL-documents figures. Under a narrowed view
  // they measure a different population, so they are withheld entirely — from
  // the rows, the goal lines, the legend and the CSV alike.
  const effectiveTarget = narrowed ? null : target
  const effectiveExpiringTarget = narrowed ? null : expiringTarget
  // Evaluated against the FULL series (its latest month), never the viewed year:
  // an earlier year's December is not where the goal stands today. Targets are
  // withheld when narrowed, so the full series IS the all-documents one here.
  const status = backlogTargetStatus(effectiveTarget, narrowedFull.months, narrowedFull.totals)

  // The expiring wave is a snapshot as of TODAY, not a monthly series, so it
  // folds against today's month rather than the series' last point. Both
  // targets end at the same `foldTargetAgainst` so "met / overdue / tracking"
  // can never be decided two ways.
  const expiringNow = expiringByType
    ? (keys ?? Object.keys(expiringByType) as Doc201GridKey[])
        .reduce((n, k) => n + (expiringByType[k] ?? 0), 0)
    : null
  const expiringStatus = expiringNow == null
    ? null
    : foldTargetAgainst(effectiveExpiringTarget, today.slice(0, 7), expiringNow)

  const hasTrend = shown.totals.length >= 2
  const netDelta = hasTrend ? shown.totals[shown.totals.length - 1] - shown.totals[0] : 0
  const netTone = netDelta > 0 ? 'text-danger-fg' : netDelta < 0 ? 'text-success-fg' : 'text-muted-foreground'
  const sparklineColor = netDelta > 0 ? 'text-danger-fg' : netDelta < 0 ? 'text-success-fg' : 'text-muted-foreground'
  const netLabel = netDelta > 0
    ? `+${netDelta.toLocaleString('en-PH')}`
    : netDelta < 0 ? `−${Math.abs(netDelta).toLocaleString('en-PH')}` : '0'

  // Only render the comparison row when the two series actually line up —
  // they come from the same RPC over the same month range, but a length
  // mismatch would silently offset every cell by a column. Under a narrowed
  // view the company series is all-documents and would not be like-for-like,
  // so it is withheld too.
  // `companyTotals` spans the FULL series, so cut it by the same month keys as
  // the shown year before the alignment check (else it never matches once two
  // years exist).
  const companyShown =
    companyTotals && companyTotals.length === data.months.length
      ? shown.months.map((m) => companyTotals[data.months.indexOf(m)])
      : null
  const comparison = !narrowed && isScoped && companyShown ? companyShown : null

  const monthLabels = shown.months.map(
    (m) => `${monthLabel(m)}${m < DOC201_HISTORY_EXACT_FROM_MONTH ? ' *' : ''}`,
  )
  const shownHasToday = shown.months.includes(today.slice(0, 7))
  const csvRows = buildExpiredHistoryCsvRows(shown, {
    companyTotals: comparison,
    target: effectiveTarget,
    expiringTarget: shownHasToday ? effectiveExpiringTarget : null,
    // The ≤30d snapshot is "as of today": only meaningful in the year that holds today.
    expiringNow: shownHasToday ? expiringNow : null,
    priorTotal: shown.priorTotal,
  })
  const csvColumns = buildExpiredHistoryCsvColumns(shown.months, monthLabels)

  // `?tab=records&window=expired&type=…` on Overview; an absolute path from
  // the detachment page. Either way the caller owns the scope.
  const typeLinkFor = (typeId: string) =>
    recordsHref
      ? `${recordsHref}${recordsHref.includes('?') ? '&' : '?'}tab=records&window=expired&type=${typeId}`
      : `?tab=records&window=expired&type=${typeId}`

  const colCount = shown.months.length + 1

  // A month's cells open its saved list only when that month is frozen AND its list is 'complete' (never the current month, never a pre-list month).
  // The link carries the cell's own document types and the table's scope, so the list's count line is the number the user clicked.
  const currentMonth = today.slice(0, 7)
  const listLinked = (m: string) => m !== currentMonth && m >= DOC201_MONTH_LIST_FROM && shown.detailMonths[m] === 'complete'
  const showListFootnote = shown.months.some((m) => m < DOC201_MONTH_LIST_FROM)
  // The standing note spans the WHOLE series (an unsaved list in another year still needs fixing), whatever year or view is shown.
  const unsavedListMonths = data.months.filter((m) => data.detailMonths[m] === 'unavailable')
  const countCell = (n: number, m: string, keys: readonly Doc201GridKey[] | null, what: string) =>
    n > 0 && listLinked(m) ? (
      <Link
        href={monthListHref(m, keys, detachmentId)}
        title={`Open the saved list: ${what}, end of ${monthYearLabel(m)}`}
        className={cn(TAP_MD, 'inline-flex items-center justify-end md:inline rounded underline decoration-dotted underline-offset-2 hover:text-link')}
      >
        {n.toLocaleString('en-PH')}
      </Link>
    ) : (
      n.toLocaleString('en-PH')
    )
  // ONLY the backlog target is a line on this chart — it measures the same
  // population the series does. The expiring goal gets its own meter (see
  // ExpiringMeter for the measurement that settled it).
  const goalLines = effectiveTarget
    ? [{ ...TARGET_LINE, label: DOC201_TARGET_COPY.backlog.label, value: effectiveTarget.value }]
    : []

  return (
    <>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="group" aria-label="Show year" className="flex flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground">
          {years.map((y) => (
            <button
              key={y}
              type="button"
              onClick={() => selectYear(y)}
              aria-pressed={year === y}
              className={cn(
                TAP_MD,
                'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium tabular-nums whitespace-nowrap transition-all',
                'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                year === y ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
              )}
            >
              {y}
            </button>
          ))}
        </div>
        <DocFilterChips view={view} onSelect={selectView} ariaLabel="Filter monthly history by document" />
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={copyForKpiSheet}
            title={isScoped
              ? `Copies ${kpiYear} ${scopeName ? `${scopeName}'s` : "this detachment's"} figures (not the company-wide ones) for the Expired 201 block of the KPI sheet: NBI, Barangay, Police, Neuro, Drugtest, TOTAL × JAN–DEC. Paste into the JAN cell.`
              : `Copies ${kpiYear} company-wide figures for the Expired 201 block of the KPI sheet: NBI, Barangay, Police, Neuro, Drugtest, TOTAL × JAN–DEC. Paste into the JAN cell.`}
            className={cn(
              TAP_MD,
              'inline-flex items-center gap-1.5 rounded-md border border-input px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted',
            )}
          >
            {kpiCopied ? (
              <>
                <CheckCircle2 aria-hidden="true" className="h-3.5 w-3.5 text-success-fg" />
                Copied!
              </>
            ) : (
              <>
                <ClipboardCopy aria-hidden="true" className="h-3.5 w-3.5" />
                {isScoped ? 'Copy for KPI sheet (this detachment)' : 'Copy for KPI sheet'}
              </>
            )}
          </button>
          <ListExportMenu<ExpiredHistoryCsvRow>
            label={label}
            csv={{ filename: `${filename}${viewOption.csvSuffix}`, columns: csvColumns, rows: csvRows }}
          />
          {expiringStatus && <ExpiringMeter status={expiringStatus} />}
          {hasTrend && (
            <>
              <div className="flex flex-col items-center gap-0.5">
                <TrendSparkline
                  points={shown.totals}
                  minPoints={2}
                  width={120}
                  height={32}
                  color={sparklineColor}
                  references={goalLines.map((g) => ({ value: g.value, color: g.color, dash: g.dash }))}
                />
                {/* A legend, not decoration: two goal lines on a 120px
                    sparkline are only readable if something names them. */}
                {goalLines.length > 0 && (
                  <span className="flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                    {goalLines.map((g) => (
                      <span key={g.label} className="inline-flex items-center gap-1 whitespace-nowrap">
                        <span aria-hidden className={`inline-block h-0.5 w-3 ${g.swatch}`} />
                        {g.label}
                      </span>
                    ))}
                  </span>
                )}
              </div>
              <div className="text-right">
                <p className={`text-xs font-medium tabular-nums ${netTone}`}>
                  {netLabel} since {monthLabel(shown.months[0])}
                </p>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-max text-xs">
          <thead>
            <tr className="border-b text-muted-foreground">
              <th className="py-1.5 pr-3 text-left font-medium">Document</th>
              {shown.months.map((m) => {
                const isCurrent = m === today.slice(0, 7)
                const isEstimate = m < DOC201_HISTORY_EXACT_FROM_MONTH
                const frozenAt = shown.frozenMonths[m]
                const lockTitle = frozenAt
                  ? `${frozenMonthTitle(frozenAt)}${shown.detailMonths[m] === 'unavailable' ? '. List not saved for this month' : ''}`
                  : ''
                return (
                  <th key={m} className="py-1.5 pl-3 text-right font-medium whitespace-nowrap">
                    {frozenAt ? (
                      <span
                        role="img"
                        title={lockTitle}
                        aria-label={lockTitle}
                        data-testid="frozen-month-lock"
                        className="mr-1 inline-block align-[-1px] text-muted-foreground"
                      >
                        <Lock aria-hidden="true" className="h-3 w-3" />
                      </span>
                    ) : null}
                    {monthLabel(m)}
                    {isEstimate ? ' *' : ''}
                    {isCurrent ? <span className="block text-xs font-normal text-muted-foreground">to date</span> : null}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {shown.rows.map((row) => {
              const typeId = typeIdByKey[row.docKey]
              return (
                <tr key={row.docKey} className="border-b">
                  <td className="py-1.5 pr-3 text-foreground">
                    {typeId ? (
                      <Link
                        href={typeLinkFor(typeId)}
                        title={DOC201_GRID_FULL_LABELS[row.docKey]}
                        className={cn(TAP_MD, 'inline-flex items-center md:inline rounded hover:text-link hover:underline')}
                      >
                        {DOC201_GRID_SHORT_LABELS[row.docKey]}
                      </Link>
                    ) : (
                      <span title={DOC201_GRID_FULL_LABELS[row.docKey]}>
                        {DOC201_GRID_SHORT_LABELS[row.docKey]}
                      </span>
                    )}
                  </td>
                  {row.counts.map((n, i) => (
                    <td key={shown.months[i]} className="py-1.5 pl-3 text-right tabular-nums text-foreground">
                      {countCell(n, shown.months[i], [row.docKey], DOC201_GRID_FULL_LABELS[row.docKey])}
                    </td>
                  ))}
                </tr>
              )
            })}
            <tr className="border-t font-semibold">
              <td className="py-1.5 pr-3 text-foreground">Total</td>
              {shown.totals.map((n, i) => (
                <td key={shown.months[i]} className="py-1.5 pl-3 text-right tabular-nums text-foreground">
                  {countCell(n, shown.months[i], keys, narrowed ? viewOption.label : 'all documents')}
                </td>
              ))}
            </tr>
            <tr className="text-muted-foreground">
              <td className="py-1.5 pr-3">Change</td>
              {shown.totals.map((n, i) => {
                const prev = i === 0 ? shown.priorTotal : shown.totals[i - 1]
                if (prev === null) {
                  return <td key={shown.months[i]} className="py-1.5 pl-3 text-right tabular-nums">—</td>
                }
                const delta = n - prev
                return (
                  <td
                    key={shown.months[i]}
                    className={`py-1.5 pl-3 text-right tabular-nums ${
                      delta > 0 ? 'text-danger-fg' : delta < 0 ? 'text-success-fg' : ''
                    }`}
                  >
                    {delta > 0 ? `+${delta.toLocaleString('en-PH')}` : delta.toLocaleString('en-PH')}
                  </td>
                )
              })}
            </tr>

            {/* Scoped only: the same month-ends measured across the whole
                org, so "is this site's backlog moving with the company or
                against it" is answerable without a second page. Rendered
                as a share (n of N) rather than two bare numbers — the raw
                company figure alone invites reading it as this site's. */}
            {comparison && (
              <tr className="border-t text-muted-foreground">
                <td className="py-1.5 pr-3 whitespace-nowrap">Company-wide</td>
                {comparison.map((n, i) => {
                  const share = n > 0 ? (shown.totals[i] / n) * 100 : 0
                  return (
                    <td key={shown.months[i]} className="py-1.5 pl-3 text-right tabular-nums">
                      {n.toLocaleString('en-PH')}
                      <span className="block text-xs text-muted-foreground">
                        {n > 0 ? `${share.toFixed(1)}% here` : '—'}
                      </span>
                    </td>
                  )
                })}
              </tr>
            )}

            {/* One row each, spanning the month columns: a target is a single
                figure with a single deadline, not a per-month series, and
                faking a glide path would invent a plan nobody set. */}
            {status && (
              <TargetRow status={status} colSpan={colCount - 1} label={DOC201_TARGET_COPY.backlog.label} />
            )}
            {expiringStatus && (
              <TargetRow status={expiringStatus} colSpan={colCount - 1} label={DOC201_TARGET_COPY.expiring.label} />
            )}
          </tbody>
        </table>
      </div>

      {showListFootnote && (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="month-list-footnote">List available from November 2026</p>
      )}
      {unsavedListMonths.length > 0 && (
        <div data-testid="month-list-unsaved-note" className="mt-2 space-y-1 rounded-md border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-fg-strong">
          {unsavedListMonths.map((m) => (
            <p key={m} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>The list for {monthYearLabel(m)} could not be saved; the totals are safe.</span>
              {canEdit ? <RebuildMonthListButton month={m} /> : null}
            </p>
          ))}
        </div>
      )}

      {narrowed && (target || expiringTarget) && (
        <p className="mt-2 text-xs text-warning-fg">
          Targets are hidden in this view — they were set against the all-documents
          totals, so comparing them to a Total for just {viewOption.label} would measure a
          different population.
        </p>
      )}
      {expiringStatus && (
        <p className="mt-2 text-xs text-muted-foreground">
          {DOC201_TARGET_COPY.expiring.label} measures a different, LEADING population from the
          table above: {expiringStatus.latest.toLocaleString('en-PH')} documents due within 30 days
          as of today, not documents already lapsed. It is shown as its own meter rather than a
          second line on the trend — one snapshot has no place on a time axis, and folding a
          hundreds-scale figure into a thousands-scale chart flattens the backlog line it sits on.
        </p>
      )}
    </>
  )
}
