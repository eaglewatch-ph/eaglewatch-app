'use client'

// app/dashboard/reports/admin/sa-payroll/compliance/ComplianceMatrix.tsx
//
// The SA × period compliance grid. One row per Security Assistant, one column per
// elapsed payroll period (newest on the left), one glyph per cell.
//
// Not on QueuePageShell: that shell models "a list of records grouped by status",
// and this is a matrix whose columns are data. Sizing is handled by a horizontal
// scroll container with the SA column frozen, which is the same treatment the Out
// Guards tracker uses for the shape the shell doesn't cover.

import { useCallback, useTransition } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { BellRing } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { fmtDate } from '@/lib/movements/format'
import type { SaPeriod } from '@/lib/sa-payroll/periods'
import type { ComplianceRow, ObligationStatus } from '@/lib/sa-payroll/obligations'
import type { CellBadge, ComplianceSummary, OpenSummary } from '@/lib/sa-payroll/compliance-view'
import { cellKeyOf, DEFAULT_OPEN_DUTY_WINDOW } from '@/lib/sa-payroll/open-duty-shared'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { nudgeSaAllOwed } from '../queue-actions'
import { exportComplianceRows } from '../export-actions'
import { COMPLIANCE_CSV_COLUMNS, type ComplianceCsvRow } from './compliance-csv'
import { DETAIL_BASE } from '../queue-config'
import { saPayrollHref } from '@/lib/sa-payroll/hrefs'
import { waitingFixLabel } from '@/lib/sa-payroll/corrections/waiting-links'
import type { PendingCell } from '@/lib/sa-payroll/corrections/pending-cells'
import { actionFailureText } from '@/lib/ui/failure-text'

/** Cell presentation per obligation status. `missing` and `draft` are BOTH gaps
 *  but read differently to a reviewer — one is "never touched it", the other is
 *  "started and abandoned it" — so they get distinct glyphs rather than sharing a
 *  single "not submitted" bucket. */
const CELL: Record<ObligationStatus, { glyph: string; cls: string; label: string }> = {
  approved:  { glyph: '✓', cls: 'bg-green-100 text-green-800',  label: 'Approved' },
  submitted: { glyph: '•', cls: 'bg-amber-100 text-amber-800',  label: 'Submitted, awaiting review' },
  denied:    { glyph: '✕', cls: 'bg-rose-100 text-rose-800',    label: 'Denied' },
  draft:     { glyph: '◦', cls: 'bg-slate-100 text-slate-500',  label: 'Started but never submitted' },
  missing:   { glyph: '–', cls: 'bg-white text-gray-300 border border-dashed border-gray-300', label: 'Never opened' },
}

/** A period that ended before this SA's first sound-off — nothing existed to
 *  submit, so the cell is history, not a miss. Hatched, and excluded from the
 *  submission rate and the owed/overdue counts (obligations.ts `preData`). */
const PRE_DATA = {
  glyph: '·',
  cls: 'text-gray-300 border border-gray-200 bg-[repeating-linear-gradient(135deg,#f9fafb_0px,#f9fafb_3px,#f3f4f6_3px,#f3f4f6_6px)]',
  label: 'Pre-dates first sound-off (not counted)',
} as const

function rateClass(rate: number | null): string {
  if (rate === null) return 'text-gray-400'
  if (rate === 100) return 'text-green-700'
  if (rate >= 75) return 'text-amber-700'
  return 'text-rose-700'
}

/** The Open duties tab (Task 6): the cell badges and the "more in the current period" note deep-link into it. */
const OPEN_DUTIES_BASE = '/dashboard/reports/admin/sa-payroll/open-duties'
const openDutiesHref = (saId?: string, periodId?: string) => {
  const q = new URLSearchParams()
  if (saId) q.set('sa', saId)
  if (periodId) q.set('period', periodId)
  const qs = q.toString()
  return qs ? `${OPEN_DUTIES_BASE}?${qs}` : OPEN_DUTIES_BASE
}
/** The bulk reminder lives on the Open duties tab (that is where each row's reminder reach is known); this link carries the window only. */
const remindOpenDutiesHref = (windowSize: number) =>
  windowSize === DEFAULT_OPEN_DUTY_WINDOW ? OPEN_DUTIES_BASE : `${OPEN_DUTIES_BASE}?window=${windowSize}`
const SA_REPORTS_DENIED = "Your admin role can't open Security Assistant reports"
const SCAN_FAILED = "Couldn't read sound-offs"

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** "Last sound-off" cell text: days since; null = no sound-off on record; 'unknown' = the read failed. */
function lastSoundoffText(v: number | null | 'unknown' | undefined): { text: string; title: string; cls: string } {
  if (v === undefined || v === 'unknown') return { text: 'unknown', title: "Couldn't read the last sound-off", cls: 'text-gray-500' }
  if (v === null) return { text: '—', title: 'No sound-off on record', cls: 'text-gray-300' }
  return { text: v === 0 ? 'today' : v === 1 ? '1 day ago' : `${v} days ago`, title: 'Days since this SA last filed a sound-off', cls: 'text-gray-700' }
}

type Props = {
  periods: SaPeriod[]
  rows: ComplianceRow[]
  saNames: Record<string, string>
  saHasAccount: Record<string, boolean>
  todayPht: string
  windowSize: number
  windowOptions: number[]
  gapsOnly: boolean
  /** "Only SAs with open duties" filter is on (the server already filtered `rows`). */
  openOnly: boolean
  canNudge: boolean
  /** viewer can open reports-sa pages (the SA payroll page the missing-cell glyph links to) */
  canOpenSaPages: boolean
  summary: ComplianceSummary
  /** key = cellKeyOf(saId, period.start_date); only displayed owed non-pre-data cells have one */
  badges: Record<string, CellBadge>
  /** key = cellKeyOf(saId, period.start_date); only owed (draft / missing) cells with a waiting SA correction request aimed at that period have one */
  pendingByCell: Record<string, PendingCell>
  /** the waiting-requests read failed: one banner, no chips (unknown, never none) */
  pendingUnknown: boolean
  /** The current (unfinished) period: the "more blocking in the current period" note deep-links to it. */
  currentPeriodId: string | null
  /** the open-duty scan could not be read: badges are "?" and the numbers unknown */
  scanUnavailable: boolean
  openSummary: OpenSummary
  /** days since each SA's last sound-off; null = none on record, 'unknown' = the read failed */
  lastSoundoffDays: Record<string, number | null | 'unknown'>
  /** Replayed by the CSV export (ListExportMenu → exportComplianceRows). */
  exportParams: Record<string, string>
  exportFilename: string
}

export default function ComplianceMatrix(props: Props) {
  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()

  const setParam = useCallback(
    (key: string, value: string | null) => {
      writeParams((sp) => {
        if (value) sp.set(key, value)
        else sp.delete(key)
      })
    },
    [writeParams],
  )

  function nudge(saId: string) {
    startTransition(async () => {
      try {
        const res = await nudgeSaAllOwed(saId)
        if (res.ok) toast.success(`${props.saNames[saId] ?? 'SA'}: ${res.message}`)
        else toast.error(`${props.saNames[saId] ?? 'SA'}: ${res.error}`, { duration: 6000 })
      } catch (e) {
        // Rejected action (stale action ids after a deploy, dropped connection): fixed words, never the exception text.
        addBreadcrumbLazy('action.rejected', 'sa-payroll:compliance-nudge')
        toast.error(actionFailureText(e, 'Reminder failed — check your connection and try again. It may already have been sent.'), { duration: 6000 })
      }
    })
  }

  const currentWindow = params.get('window') ?? String(props.windowSize)
  const colSpan = props.periods.length + 4 + (props.canNudge ? 1 : 0)

  return (
    <>
      {/* Summary strip */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Card
          label="On-time submission rate"
          value={props.summary.rate === null ? '—' : `${props.summary.rate}%`}
          hint={`${props.summary.totalSubmitted} of ${props.summary.totalElapsedCells} SA-periods have a submitted DMC.${
            props.summary.totalPreData > 0
              ? ` ${props.summary.totalPreData} pre-data ${props.summary.totalPreData === 1 ? 'period is' : 'periods are'} not counted.`
              : ''
          }`}
          tone={props.summary.rate !== null && props.summary.rate < 75 ? 'red' : props.summary.rate === 100 ? 'green' : 'amber'}
        />
        <Card
          label="SAs with gaps"
          value={`${props.summary.sasWithGaps} of ${props.summary.saCount}`}
          hint="Security Assistants missing at least one finished period."
          tone={props.summary.sasWithGaps > 0 ? 'amber' : 'green'}
        />
        <Card
          label="Past deadline"
          value={props.summary.totalOverdue}
          hint="Outstanding SA-periods whose DMC submission date has already passed."
          tone={props.summary.totalOverdue > 0 ? 'red' : 'green'}
        />
        <Card
          label="Periods shown"
          value={props.periods.length}
          hint="Finished payroll periods in the window below, newest first."
          tone="neutral"
        />
        <OpenDutiesCard openSummary={props.openSummary} />
      </div>

      {props.scanUnavailable && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Couldn&apos;t read sound-offs right now — open duties are unknown (shown as <strong>?</strong>), not zero.
          Try again in a moment.
        </p>
      )}
      {props.pendingUnknown && (
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Couldn&apos;t check waiting correction requests — a cell may have a fix waiting that isn&apos;t marked here. Try again in a moment.
        </p>
      )}
      {props.openSummary.currentPeriodOpen > 0 && (
        <p className="text-xs text-gray-600">
          <Link
            href={openDutiesHref(undefined, props.currentPeriodId ?? undefined)}
            className={cn('inline-flex items-center font-medium text-red-700 underline', TAP_MD)}
          >
            {props.openSummary.currentPeriodOpen} more blocking in the current period
          </Link>{' '}
          — the matrix counts finished periods only.
        </p>
      )}

      {/* Controls */}
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[150px]">
          <span className="mb-1 block text-xs text-gray-500">Window</span>
          <select
            aria-label="How many finished payroll periods to show"
            value={currentWindow}
            onChange={(e) => setParam('window', e.currentTarget.value)}
            className={cn('w-full rounded border border-gray-300 px-2 text-sm', TAP_SELECT_MD)}
          >
            {props.windowOptions.map((n) => (
              <option key={n} value={n}>Last {n} periods</option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={() => setParam('gaps', props.gapsOnly ? null : '1')}
          aria-pressed={props.gapsOnly}
          className={cn(
            'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
            TAP_MD,
            'md:min-h-[40px]',
            props.gapsOnly
              ? 'border-rose-500 bg-rose-100 text-rose-800'
              : 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
          )}
        >
          <span aria-hidden>{props.gapsOnly ? '●' : '○'}</span>
          <span>Only SAs with gaps</span>
        </button>
        <button
          type="button"
          onClick={() => setParam('open', props.openOnly ? null : '1')}
          aria-pressed={props.openOnly}
          className={cn(
            'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
            TAP_MD,
            'md:min-h-[40px]',
            props.openOnly
              ? 'border-red-500 bg-red-100 text-red-800'
              : 'border-red-200 bg-red-50 text-red-700 hover:bg-red-100'
          )}
        >
          <span aria-hidden>{props.openOnly ? '●' : '○'}</span>
          <span>Only SAs with open duties</span>
        </button>
        {props.canNudge && !props.scanUnavailable && (
          <Link
            href={remindOpenDutiesHref(props.windowSize)}
            className={cn('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-800 hover:bg-blue-100', TAP_MD, 'md:min-h-[40px]')}
          >
            <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
            Remind SAs with open duties →
          </Link>
        )}
        <Legend />
        {/* Fetched on click by the admin-gated action; it runs the SAME load as this page, so the file is every cell of the rows
            above. An unreadable input or scan makes the action reject (a generic alert) — a download never ships an empty or partial file. */}
        <div className="ml-auto">
          <ListExportMenu<ComplianceCsvRow>
            label="Compliance"
            csv={{ filename: props.exportFilename, columns: COMPLIANCE_CSV_COLUMNS, fetchRows: () => exportComplianceRows(props.exportParams) }}
          />
        </div>
      </div>

      {/* Matrix. Vertical scroll container so the header row can stick; the SA
          column is frozen so a name stays readable while scrolling periods. */}
      <div className="overflow-auto rounded-xl border border-gray-200 bg-white max-h-[70dvh]">
        <table className="w-full border-separate border-spacing-0 text-sm">
          <thead>
            <tr>
              <th
                scope="col"
                className="sticky left-0 top-0 z-20 border-b border-gray-200 bg-gray-50 px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider text-gray-600"
              >
                Security Assistant
              </th>
              <th
                scope="col"
                className="sticky top-0 z-10 border-b border-gray-200 bg-gray-50 px-2 py-2 text-center text-xs font-semibold uppercase tracking-wider text-gray-600"
              >
                Rate
              </th>
              <th
                scope="col"
                className="sticky top-0 z-10 border-b border-gray-200 bg-gray-50 px-2 py-2 text-center text-xs font-semibold uppercase tracking-wider text-gray-600"
              >
                Owed
              </th>
              <th
                scope="col"
                className="sticky top-0 z-10 whitespace-nowrap border-b border-gray-200 bg-gray-50 px-2 py-2 text-center text-xs font-semibold uppercase tracking-wider text-gray-600"
              >
                Last sound-off
              </th>
              {props.periods.map((p) => (
                <th
                  key={p.id}
                  scope="col"
                  title={`${p.period_code} · ${fmtDate(p.start_date)} → ${fmtDate(p.end_date)}`}
                  className="sticky top-0 z-10 whitespace-nowrap border-b border-gray-200 bg-gray-50 px-2 py-2 text-center text-[11px] font-semibold text-gray-600"
                >
                  {p.period_code}
                </th>
              ))}
              {props.canNudge && (
                <th
                  scope="col"
                  className="sticky top-0 z-10 border-b border-gray-200 bg-gray-50 px-2 py-2 text-right text-xs font-semibold uppercase tracking-wider text-gray-600"
                >
                  Remind
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {props.rows.length === 0 && (
              <tr>
                <td colSpan={colSpan} className="px-4 py-10 text-center text-sm text-gray-500">
                  {props.openOnly
                    ? '✅ No Security Assistant has open duties in this window.'
                    : '✅ Every Security Assistant has submitted a DMC for every finished period in this window.'}
                </td>
              </tr>
            )}
            {props.rows.map((row) => {
              const byPeriod = new Map(row.cells.map((c) => [c.period.id, c]))
              const hasAccount = props.saHasAccount[row.saId]
              const last = lastSoundoffText(props.lastSoundoffDays[row.saId])
              return (
                <tr key={row.saId} className="hover:bg-gray-50">
                  <th
                    scope="row"
                    className="sticky left-0 z-10 border-b border-gray-100 bg-white px-3 py-2 text-left font-medium text-gray-900 hover:bg-gray-50"
                  >
                    <span className="block truncate">{props.saNames[row.saId] ?? 'Unknown SA'}</span>
                    {!hasAccount && (
                      <span
                        className="text-[11px] font-normal text-amber-700"
                        title="This SA has no linked app account, so no reminder can reach them in-app."
                      >
                        no app account
                      </span>
                    )}
                  </th>
                  <td className={`border-b border-gray-100 px-2 py-2 text-center tabular-nums font-semibold ${rateClass(row.submissionRate)}`}>
                    {row.submissionRate === null ? '—' : `${row.submissionRate}%`}
                  </td>
                  <td className="border-b border-gray-100 px-2 py-2 text-center tabular-nums">
                    {row.owedCount === 0 ? (
                      <span className="text-gray-300">0</span>
                    ) : (
                      <span className={row.overdueCount > 0 ? 'font-semibold text-rose-700' : 'font-medium text-amber-700'}>
                        {row.owedCount}
                        {row.overdueCount > 0 && (
                          <span className="ml-1 text-[11px] font-normal" title={`${row.overdueCount} past their DMC submission date`}>
                            ({row.overdueCount} late)
                          </span>
                        )}
                      </span>
                    )}
                  </td>
                  <td className={cn('whitespace-nowrap border-b border-gray-100 px-2 py-2 text-center text-xs tabular-nums', last.cls)} title={last.title}>
                    {last.text}
                  </td>
                  {props.periods.map((p) => {
                    const cell = byPeriod.get(p.id)
                    // Pre-data wins over status: a stray DMC row on an
                    // impossible period still reads as "not counted".
                    const spec = cell?.preData ? PRE_DATA : CELL[cell?.status ?? 'missing']
                    const title = [
                      `${props.saNames[row.saId] ?? 'SA'} · ${p.period_code}`,
                      spec.label,
                      cell?.overdue && cell.deadline ? `Overdue since ${fmtDate(cell.deadline)}` : null,
                    ].filter(Boolean).join(' — ')
                    const inner = (
                      <span
                        className={`inline-flex h-6 w-6 items-center justify-center rounded text-xs font-semibold ${spec.cls} ${
                          cell?.overdue ? 'ring-1 ring-rose-400' : ''
                        }`}
                      >
                        {spec.glyph}
                      </span>
                    )
                    const badge = cell?.preData ? undefined : props.badges[cellKeyOf(row.saId, p.start_date)]
                    const fixWaiting = props.pendingUnknown || cell?.preData ? undefined : props.pendingByCell[cellKeyOf(row.saId, p.start_date)]
                    const isMissing = !cell?.preData && !cell?.dmcId && (cell?.status ?? 'missing') === 'missing'
                    return (
                      <td key={p.id} className="border-b border-gray-100 px-2 py-2 text-center" title={title}>
                        {/* A cell with a DMC row deep-links to it. A `missing` cell opens the SA's own payroll page for
                            that period — a reports-sa page, so only for a viewer who can open it. */}
                        {cell?.dmcId ? (
                          <Link
                            href={`${DETAIL_BASE}/${cell.dmcId}`}
                            className={cn('inline-flex items-center justify-center md:inline', TAP_MD)}
                          >
                            {inner}
                          </Link>
                        ) : isMissing && props.canOpenSaPages ? (
                          <Link
                            href={saPayrollHref('payroll', { sa: row.saId, period: p.id })}
                            className={cn('inline-flex items-center justify-center md:inline', TAP_MD)}
                          >
                            {inner}
                          </Link>
                        ) : isMissing ? (
                          <span title={SA_REPORTS_DENIED}>{inner}</span>
                        ) : (
                          inner
                        )}
                        {badge && <OpenDutyBadge badge={badge} href={openDutiesHref(row.saId, p.id)} />}
                        {fixWaiting && <FixRequestedChip cell={fixWaiting} />}
                      </td>
                    )
                  })}
                  {props.canNudge && (
                    <td className="border-b border-gray-100 px-2 py-2 text-right">
                      {row.owedCount > 0 && (
                        <button
                          type="button"
                          onClick={() => nudge(row.saId)}
                          disabled={isPending}
                          title={`Remind this SA about all ${row.owedCount} outstanding ${row.owedCount === 1 ? 'period' : 'periods'}`}
                          className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded border border-blue-200 bg-blue-50 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50', TAP_MD)}
                        >
                          <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
                          Nudge
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </>
  )
}

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-gray-600">
      {(Object.keys(CELL) as ObligationStatus[]).map((k) => (
        <span key={k} className="inline-flex items-center gap-1">
          <span className={`inline-flex h-4 w-4 items-center justify-center rounded text-[10px] font-semibold ${CELL[k].cls}`}>
            {CELL[k].glyph}
          </span>
          {CELL[k].label}
        </span>
      ))}
      <span className="inline-flex items-center gap-1">
        <span className={`inline-flex h-4 w-4 items-center justify-center rounded text-[10px] font-semibold ${PRE_DATA.cls}`}>
          {PRE_DATA.glyph}
        </span>
        {PRE_DATA.label}
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="rounded bg-red-100 px-1 text-[10px] font-semibold text-red-700">N open</span>
        Open sound-offs blocking the DMC
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="rounded bg-sky-100 px-1 text-[10px] font-semibold text-sky-700">on duty</span>
        On duty now (not an open duty)
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="rounded bg-gray-100 px-1 text-[10px] font-semibold text-gray-500">?</span>
        Couldn&apos;t read open duties
      </span>
    </div>
  )
}

/** Second, smaller line under the glyph: the cell's open-duty state. Red "N open" links to that SA + period on the
 *  Open duties tab; "on duty" is neutral (the SA is mid-shift, not blocked); "?" = the scan could not answer. */
function OpenDutyBadge({ badge, href }: { badge: CellBadge; href: string }) {
  if (badge.state === 'unknown') {
    return (
      <span title={SCAN_FAILED} className="mt-0.5 block text-[10px] font-semibold text-gray-500">?</span>
    )
  }
  if (badge.openDutyCount > 0) {
    return (
      <Link
        href={href}
        title={`${plural(badge.openDutyCount, 'open sound-off', 'open sound-offs')} blocking this DMC — open the list`}
        className={cn('mt-0.5 inline-flex items-center justify-center rounded bg-red-100 px-1 text-[10px] font-semibold text-red-700 hover:bg-red-200', TAP_MD)}
      >
        {badge.openDutyCount} open
      </Link>
    )
  }
  if (badge.onDutyNow) {
    return (
      <span title="On duty now — not an open duty" className="mt-0.5 block rounded bg-sky-100 px-1 text-[10px] font-semibold text-sky-700">on duty</span>
    )
  }
  return null
}

/** A fix an SA asked for is waiting on a reviewer; links to that SA's waiting requests on the Corrections tab. */
function FixRequestedChip({ cell }: { cell: PendingCell }) {
  return (
    <Link
      href={cell.href}
      title="A Security Assistant asked for a sound-off fix in this period — open the Corrections tab to decide it"
      className={cn('mt-0.5 inline-flex items-center justify-center whitespace-nowrap rounded bg-blue-100 px-1 text-[10px] font-semibold text-blue-800 hover:bg-blue-200', TAP_MD)}
    >
      {waitingFixLabel(cell.count)}
    </Link>
  )
}

function OpenDutiesCard({ openSummary }: { openSummary: OpenSummary }) {
  if (!openSummary.available || openSummary.openSoundoffs === null || openSummary.blockedPeriods === null) {
    return <Card label="Open duties" value="?" hint="Open duties unknown" tone="amber" />
  }
  const { openSoundoffs, blockedPeriods } = openSummary
  return (
    <Card
      label="Open duties"
      value={openSoundoffs}
      hint={`${plural(openSoundoffs, 'open sound-off', 'open sound-offs')} blocking ${plural(blockedPeriods, 'period', 'periods')}`}
      tone={openSoundoffs > 0 ? 'red' : 'green'}
    />
  )
}

const CARD_TONES = {
  neutral: 'bg-white border-gray-200 text-gray-900',
  green: 'bg-green-50 border-green-200 text-green-900',
  amber: 'bg-amber-50 border-amber-300 text-amber-900',
  red: 'bg-red-50 border-red-300 text-red-900',
} as const

function Card({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: string | number
  hint: string
  tone: keyof typeof CARD_TONES
}) {
  return (
    <div className={`rounded-xl border px-4 py-3 ${CARD_TONES[tone]}`} title={hint}>
      <p className="text-[11px] font-medium uppercase tracking-wider opacity-70">{label}</p>
      <p className="mt-0.5 text-2xl font-bold tabular-nums">{value}</p>
      <p className="mt-0.5 text-[11px] opacity-75">{hint}</p>
    </div>
  )
}
