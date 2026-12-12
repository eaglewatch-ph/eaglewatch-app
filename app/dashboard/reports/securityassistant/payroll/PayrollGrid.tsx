'use client'

// 🚨 Tap targets: the hour ledger below carries four opt-out markers where the
// rest of this page was sized to 44px. The argument, once, so each marker can
// stay to a line — and it is NOT the one the markers used to give ("a 44px
// control fights the rowSpan"), which is wrong: a floor binds perfectly well
// inside a rowSpan-merged cell.
//
// The grid is a `table-layout: fixed` matrix of 24 hour-rows x N dates, cells
// `px-1.5 py-0.5` over `text-xs`, in `overflow-x-auto` with 60px date columns.
// There is no card fallback at any width, so a phone does reach it — the floor
// is genuinely declined, not unreachable.
//
// A floor IS available on every one of the four: they are an anchor, a button
// and a click-handling span, none of them a cell, so plain `TAP_MD` binds.
// Measured in WebKit at 390 (`e2e/tap-targets/density-exemption-probe.mjs`,
// built from these exact class strings): each control 19 -> 44px, the fixed
// 60px columns and the table's scrollWidth unchanged — and the GRID 483.98 ->
// 1161.98px, **2.40x**, over only 12 of the ledger's 24 hour-rows.
//
// 🔑 The reason the cost is that large, and the reason the old wording had it
// backwards: a rowSpan=4 cell is already ~150px, so a 44px anchor inside it is
// free ON ITS OWN. What costs is that a ledger row is as tall as its tallest
// cell across ALL dates, so a single one-hour entry anywhere in the row drags
// the whole row — and the merged cells spanning it stretch to match (150 ->
// 376px measured). A probe whose every column is rowSpan=4 reports this as
// free; that is the fixture being wrong, not the cost being absent.
import { useCallback, useMemo, useState, useTransition } from 'react'
import type { PayrollGrid as GridType, Cell } from '@/lib/sa-payroll/grid-builder'
import { ensureSaPayrollDmc, saveCellOverride, submitPayrollForApproval, setCoverupReview } from './actions'
import { DAY_HEAD_CELL_CLASS, MARKER_BUTTON_CLASS } from './day-head-marker'
import SubmitForApproval from './SubmitForApproval'
import SubmitRefusalPanel from './SubmitRefusalPanel'
import DayFlagDot from '@/components/sa-payroll/DayFlagDot'
import { RequestCorrectionLauncher, useCanRequest } from '@/components/reports/sa-payroll/RequestCorrection'
import type { RefusedOnDutyNow, RefusedOpenDuty } from '@/lib/sa-payroll/submit-outcome'
import { Textarea } from '@/components/ui/textarea'
import { formatMins } from '@/lib/sa-payroll/format'
import {
  COVERUP_PAY_LABELS,
  COVERUP_PAY_STATUSES,
  type CoverupPayStatus,
  type CoverupReview,
} from '@/lib/sa-payroll/coverup-reviews'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  grid: GridType
  /** Null until the DMC row exists — it is now created on the first WRITE, not
   *  when the page renders (see ensureSaPayrollDmc). */
  payrollDmcId: string | null
  saId: string
  payrollPeriodId: string
  locked: boolean
  coverupReviews: Record<string, CoverupReview>
  canReviewCoverups: boolean
  /** Open admin flags by work date (date -> note), read through the viewer's session under RLS. */
  dayFlags?: Record<string, string>
  /** The day the SA may first submit this period (its last day), or null when Submit is open (submitOpensOn). Button UX only; the action is the gate. */
  submitOpensOn: string | null
  periodStart: string
  periodEnd: string
}

function fmtDay(iso: string) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    weekday: 'short', timeZone: 'UTC',
  }).toUpperCase()
}
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "6 May" from a YYYY-MM-DD work date (a calendar key, no instant, no zone). */
function dayFirst(ymd: string) {
  const [, m, d] = ymd.split('-')
  return `${Number(d)} ${MONTH_ABBR[Number(m) - 1] ?? ''}`.trim()
}
function fmtDateShort(iso: string) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'numeric', day: 'numeric', timeZone: 'UTC',
  })
}

const SOURCE_COLOR: Record<string, string> = {
  override:       'bg-purple-50 text-purple-900',
  inspection_sp:  'bg-blue-50 text-blue-900',
  inspection_det: 'bg-indigo-50 text-indigo-900',
  other_activity: 'bg-amber-50 text-amber-900',
  incident:       'bg-red-50 text-red-900',
  soundoff:       'bg-emerald-50 text-emerald-900',
  coverup:        'bg-amber-100 text-amber-900',
  dayoff:         'bg-gray-100 text-gray-500',
}

const PAY_CHIP: Record<CoverupPayStatus, string> = {
  via_guard_payroll: 'bg-gray-200 text-gray-700',
  needs_adjustment: 'bg-red-100 text-red-800',
  resolved: 'bg-emerald-100 text-emerald-800',
}

export default function PayrollGrid({ grid, payrollDmcId, saId, payrollPeriodId, locked, coverupReviews, canReviewCoverups, dayFlags, submitOpensOn, periodStart, periodEnd }: Props) {
  const [isPending, startTransition] = useTransition()
  // The row may not exist yet; once a write creates it we remember the id so a
  // second edit in the same session doesn't re-resolve it.
  const [dmcId, setDmcId] = useState<string | null>(payrollDmcId)
  const [msg, setMsg] = useState<string | null>(null)
  // The server's own list from the last open-duty refusal (the action's return value).
  const [refusal, setRefusal] = useState<RefusedOpenDuty[] | null>(null)
  // …and the Start the SA is still on shift for (refused too, but it is not a fault).
  const [refusalOnDuty, setRefusalOnDuty] = useState<RefusedOnDutyNow | null>(null)
  const [dialog, setDialog] = useState<null | {
    date: string
    hour: string
    current: Cell
  }>(null)
  const [overrideValue, setOverrideValue] = useState('')
  const [overrideStart, setOverrideStart] = useState('')
  const [overrideEnd, setOverrideEnd] = useState('')
  const [reason, setReason] = useState('')
  const [reviewDialog, setReviewDialog] = useState<null | { dtrEntryId: string; label: string; scopeKey?: string }>(null)
  const [reviewStatus, setReviewStatus] = useState<CoverupPayStatus>('via_guard_payroll')
  const [reviewNotes, setReviewNotes] = useState('')

  const totals = grid.ledger.totals

  const openDates = useMemo(
    () => new Set(grid.ledger.openDuties.map((o) => o.workDate)),
    [grid],
  )

  // The day whose red marker the SA clicked: the chooser below the table lists that day's open duties.
  const canRequest = useCanRequest()
  const [markerDay, setMarkerDay] = useState<string | null>(null)
  // days whose open duties can be targeted (a duty with no sound-off id cannot): only those red dots become buttons
  const requestableDates = useMemo(
    () => new Set(grid.ledger.openDuties.filter((o) => o.id).map((o) => o.workDate)),
    [grid],
  )
  // Closing the chooser / dialog hands focus back to the red marker that opened it (the chooser and a sent single-duty dialog unmount,
  // which would otherwise leave focus on <body>). The marker stays a button while the day has an open duty.
  const closeLauncher = useCallback(() => {
    const day = markerDay
    setMarkerDay(null)
    if (day) document.getElementById(`day-${day}`)?.querySelector<HTMLElement>('button')?.focus()
  }, [markerDay])
  const markerDuties = useMemo(
    () => (markerDay === null
      ? []
      : grid.ledger.openDuties.flatMap((o) => (o.workDate === markerDay && o.id ? [{ id: o.id, kind: o.kind, at: o.at, workDate: o.workDate }] : []))),
    [grid, markerDay],
  )

  // The SA is still on shift (Start < 24h old, no End yet): a neutral green dot, never red.
  const onDutyNowDate = grid.ledger.onDutyNow?.workDate ?? null

  // Declared day-offs the SA still logged work on — worked hours are folded
  // into the regular totals; the header marker just makes it visible.
  const dayOffWorkedDates = useMemo(
    () => new Set(
      grid.ledger.dayOffs
        .map((o) => o.workDate)
        .filter((d) => (grid.dailyLedger[d]?.workedMins ?? 0) > 0),
    ),
    [grid],
  )

  function nextHour(hhmm: string): string {
    const h = parseInt(hhmm.slice(0, 2), 10)
    return `${String(Math.min(24, h + 1)).padStart(2, '0')}:00`
  }

  function openDialog(date: string, hour: string, current: Cell) {
    if (locked) return
    setDialog({ date, hour, current })
    setOverrideValue(current?.label ?? '')
    setOverrideStart(hour)
    setOverrideEnd(nextHour(hour))
    setReason('')
  }

  /** Resolve (creating if needed) the DMC row this write belongs to. Returns
   *  null and surfaces the error when creation fails, so callers can bail. */
  async function resolveDmcId(): Promise<string | null> {
    if (dmcId) return dmcId
    const res = await ensureSaPayrollDmc({ saId, payrollPeriodId })
    if (res.error || !res.id) {
      setMsg(res.error ?? 'Could not start this DMC.')
      return null
    }
    setDmcId(res.id)
    return res.id
  }

  function handleSave() {
    if (!dialog) return
    if (overrideEnd <= overrideStart) {
      setMsg('End time must be after start time.')
      return
    }
    startTransition(async () => {
      const id = await resolveDmcId()
      if (!id) return
      const res = await saveCellOverride({
        payrollDmcId: id,
        cellDate:      dialog.date,
        cellHourStart: overrideStart,
        cellHourEnd:   overrideEnd,
        originalValue: dialog.current?.label ?? null,
        overrideValue,
        reason,
      })
      if (res.error) setMsg(res.error)
      else {
        setMsg('Saved.')
        setDialog(null)
      }
    })
  }

  function handleSubmitForApproval() {
    startTransition(async () => {
      const id = await resolveDmcId()
      if (!id) return
      const res = await submitPayrollForApproval({ payrollDmcId: id })
      const refused = res.openDuties && res.openDuties.length > 0 ? res.openDuties : null
      const refusedOnDuty = res.onDutyNow ?? null
      setRefusal(refused)
      setRefusalOnDuty(refusedOnDuty)
      // An open-duty / on-duty refusal is explained by the panel alone — never also by the banner.
      if (refused || refusedOnDuty) setMsg(null)
      else if (res.error) setMsg(res.error)
      else setMsg('Submitted for approval.')
    })
  }

  function openReviewDialog(dtrEntryId: string, label: string, scopeKey?: string) {
    if (!canReviewCoverups) return
    setReviewDialog({ dtrEntryId, label, scopeKey })
    setReviewStatus(coverupReviews[dtrEntryId]?.payStatus ?? 'via_guard_payroll')
    setReviewNotes(coverupReviews[dtrEntryId]?.notes ?? '')
  }

  function handleSaveReview() {
    if (!reviewDialog) return
    startTransition(async () => {
      const res = await setCoverupReview({
        dtrEntryId: reviewDialog.dtrEntryId,
        // the post + store the admin opened it at: the database refuses the save if the duty moved since
        scopeKey: reviewDialog.scopeKey ?? '', // none (a cell that is not a cover-up) is refused by the action
        payStatus: reviewStatus,
        notes: reviewNotes,
        payrollDmcId: dmcId || undefined,
      })
      setMsg(res.error ?? 'Cover-up review saved.')
      if (!res.error) setReviewDialog(null)
    })
  }

  // Precompute rowSpan per (date, hourIndex). Cells merge across adjacent
  // hours when their primary event AND extra slot match — so an inspection
  // spanning 17–19 still merges, and a sound-off-only extra at 18:00 breaks
  // the merge so the stacked content is preserved.
  function cellMergeKey(c: NonNullable<Cell>): string {
    const e = c.extra
    return [
      c.source, c.label, c.sourceUrl ?? '',
      e ? `${e.source}|${e.label}|${e.sourceUrl ?? ''}` : '',
    ].join('|')
  }
  const cellPlan = useMemo(() => {
    const plan: Record<string, Record<string, { skip: boolean; rowSpan: number }>> = {}
    for (const d of grid.dates) {
      plan[d] = {}
      let i = 0
      while (i < grid.hours.length) {
        const h = grid.hours[i]
        const c = grid.cells[d][h]
        if (!c) {
          plan[d][h] = { skip: false, rowSpan: 1 }
          i++
          continue
        }
        const key = cellMergeKey(c)
        let j = i + 1
        while (j < grid.hours.length) {
          const next = grid.cells[d][grid.hours[j]]
          if (!next) break
          if (cellMergeKey(next) !== key) break
          j++
        }
        const span = j - i
        plan[d][h] = { skip: false, rowSpan: span }
        for (let k = i + 1; k < j; k++) {
          plan[d][grid.hours[k]] = { skip: true, rowSpan: 1 }
        }
        i = j
      }
    }
    return plan
  }, [grid])


  return (
    <div className="space-y-3">
      {msg && (
        <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700">{msg}</div>
      )}

      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        <div className="overflow-x-auto">
          <table className="text-xs border-collapse w-full" style={{ tableLayout: 'fixed' }}>
            <thead>
              <tr className="bg-slate-900 text-white">
                <th className="px-2 py-2 border border-slate-700 text-left whitespace-nowrap sticky left-0 z-20 bg-slate-900" style={{ width: 90, minWidth: 90 }}>Hour</th>
                {grid.dates.map((d) => (
                  <th key={d} id={`day-${d}`} className={DAY_HEAD_CELL_CLASS} style={{ minWidth: 60 }}>
                    <div className="flex items-center justify-center gap-1">
                      {fmtDateShort(d)}
                      {openDates.has(d) && (canRequest && requestableDates.has(d) ? (
                        // The same red dot as a finger-sized button; geometry in ./day-head-marker.ts (the 44px box must stay inside this th).
                        // tap-ok: already 44x44 - MARKER_BUTTON_CLASS carries TAP_ICON_ALWAYS (an import, which the tap guard cannot resolve)
                        <button
                          type="button"
                          onClick={() => setMarkerDay(d)}
                          aria-label={`Request a correction — ${dayFirst(d)}`}
                          title="Incomplete duty on this day — a sound-off is missing its pair"
                          className={MARKER_BUTTON_CLASS}
                        >
                          <span aria-hidden className="inline-block w-2 h-2 rounded-full bg-red-500" />
                        </button>
                      ) : (
                        <span
                          title="Incomplete duty on this day — a sound-off is missing its pair"
                          className="inline-block w-2 h-2 rounded-full bg-red-500"
                        />
                      ))}
                      {onDutyNowDate === d && (
                        <span
                          title="On duty now — Start filed, End not yet"
                          className="inline-block w-2 h-2 rounded-full bg-emerald-400"
                        />
                      )}
                      {dayOffWorkedDates.has(d) && (
                        <span
                          title={`Worked on a day-off — ${formatMins(grid.dailyLedger[d].workedMins)} folded into regular hours`}
                          className="inline-block w-2 h-2 rounded-full bg-amber-500"
                        />
                      )}
                      {dayFlags?.[d] !== undefined && <DayFlagDot note={dayFlags[d]} withNote={false} />}
                    </div>
                    <div className="text-xs font-normal opacity-80">{fmtDay(d)}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {grid.hours.map((h) => {
                const endH = String(parseInt(h.slice(0, 2), 10) + 1).padStart(2, '0') + ':00'
                return (
                  <tr key={h}>
                    <td className="px-2 py-1 border border-gray-200 bg-gray-50 text-gray-700 font-mono whitespace-nowrap sticky left-0 z-10" style={{ width: 90, minWidth: 90 }}>
                      {h}–{endH}
                    </td>
                    {grid.dates.map((d) => {
                      const info = cellPlan[d][h]
                      if (info.skip) return null
                      const cell = grid.cells[d][h]
                      const shaded = grid.shading[d]?.[h] === 'duty'
                      const color = cell
                        ? SOURCE_COLOR[cell.source]
                        : shaded
                          ? 'bg-emerald-50/60 text-gray-400'
                          : 'bg-white text-gray-400'
                      const hasLink = !!cell?.sourceUrl
                      const mergedSuffix = info.rowSpan > 1 ? `  ·  ${info.rowSpan}hrs` : ''
                      const primaryTip = cell
                        ? (cell.tooltip ? `${cell.tooltip}${mergedSuffix}` : `${cell.label} (${cell.source})${mergedSuffix}`)
                        : ''
                      const extraTip = cell?.extra
                        ? `\n\n— Also at this hour —\n${cell.extra.tooltip ?? `${cell.extra.label} (${cell.extra.source})`}`
                        : ''
                      const tipText = primaryTip + extraTip
                      return (
                        <td
                          key={d + h}
                          rowSpan={info.rowSpan}
                          className={`border border-gray-200 text-center ${color} relative group align-middle`}
                          title={tipText || 'Empty'}
                          style={cell?.source === 'coverup' ? {
                            backgroundImage:
                              'repeating-linear-gradient(45deg, transparent, transparent 6px, rgba(217, 119, 6, 0.12) 6px, rgba(217, 119, 6, 0.12) 12px)',
                          } : undefined}
                        >
                          {hasLink ? (
                            // tap-ok: the source link inside an hour-ledger cell. `TAP_MD`
                            // binds here (it already has `block w-full`) and is declined —
                            // measured 19 -> 44px, which takes the grid to 2.40x on a
                            // phone. Top-of-file note.
                            <a
                              href={cell!.sourceUrl!}
                              target="_blank"
                              rel="noreferrer"
                              className="block w-full px-1.5 py-0.5 text-xs leading-tight break-words whitespace-normal hover:underline"
                            >
                              {cell!.label}
                            </a>
                          ) : (
                            <span
                              // tap-ok: the no-source-URL twin of the <a> next to it —
                              // same `block w-full` box, same available-and-declined
                              // `TAP_MD`, and it has to match its twin or the two
                              // branches of one cell would be different heights.
                              // Top-of-file note.
                              className={`block w-full px-1.5 py-0.5 text-xs leading-tight break-words whitespace-normal ${locked ? '' : 'cursor-pointer'}`}
                              onClick={() => !locked && openDialog(d, h, cell)}
                            >
                              {cell?.label ?? ''}
                            </span>
                          )}
                          {cell?.source === 'coverup' && cell.coverupDtrEntryId && (() => {
                            const dtrEntryId = cell.coverupDtrEntryId
                            const status = coverupReviews[dtrEntryId]?.payStatus ?? 'via_guard_payroll'
                            return (
                              // tap-ok: the cover-up pay chip. A `<button>` needs nothing
                              // but the constant (#1039) and `TAP_MD` measures 14.5 ->
                              // 44px on it — declined for the row-height reason in the
                              // top-of-file note, not for the chip's own sake.
                              <button
                                type="button"
                                disabled={!canReviewCoverups}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  openReviewDialog(dtrEntryId, cell.label, cell.coverupScopeKey)
                                }}
                                className={`mt-0.5 inline-block rounded px-1 py-px text-[10px] leading-tight font-medium ${PAY_CHIP[status]} ${canReviewCoverups ? 'cursor-pointer hover:opacity-80' : 'cursor-default'}`}
                                title={canReviewCoverups ? 'Set cover-up pay status' : COVERUP_PAY_LABELS[status]}
                              >
                                {COVERUP_PAY_LABELS[status]}
                              </button>
                            )
                          })()}
                          {cell?.extra && (
                            <div
                              className={`block w-full px-1.5 py-0.5 text-[10px] leading-tight break-words whitespace-normal border-t border-current/20 ${SOURCE_COLOR[cell.extra.source] ?? ''}`}
                              title={cell.extra.tooltip ?? cell.extra.label}
                            >
                              {cell.extra.sourceUrl ? (
                                // tap-ok: the "extra" source link, one `<div>` deeper in
                                // the same cell. Its floor is `TAP_MD` plus `inline-flex
                                // items-center md:inline` (a bare inline anchor ignores
                                // min-height) — 11.78 -> 44px, declined. Top-of-file note.
                                <a
                                  href={cell.extra.sourceUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="hover:underline"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {cell.extra.label}
                                </a>
                              ) : (
                                cell.extra.label
                              )}
                            </div>
                          )}
                          {!locked && (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); openDialog(d, h, cell) }}
                              title="Override"
                              className={cn('absolute top-0 right-0 flex items-center justify-center text-[9px] text-gray-400 hover:text-blue-700 sm:opacity-0 sm:group-hover:opacity-100', TAP_ICON_ALWAYS)}
                            >
                              ✎
                            </button>
                          )}
                          {cell && (
                            <div className="pointer-events-none absolute z-30 hidden group-hover:block bottom-full left-1/2 -translate-x-1/2 mb-1 whitespace-pre rounded-md bg-slate-900 text-white text-[11px] font-normal px-2 py-1 shadow-lg">
                              {tipText}
                            </div>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                )
              })}
              <tr className="bg-slate-100">
                <td className="px-2 py-1 border border-gray-200 font-semibold text-gray-800 sticky left-0 z-10 bg-slate-100" style={{ width: 90, minWidth: 90 }}>McDo</td>
                {grid.dates.map((d) => (
                  <td key={d} className="px-1 py-1 border border-gray-200 text-center font-mono font-semibold text-gray-900 bg-slate-100">
                    {grid.dailyLedger[d].mcdo ? formatMins(grid.dailyLedger[d].mcdo) : ''}
                  </td>
                ))}
              </tr>
              <tr className="bg-slate-100">
                <td className="px-2 py-1 border border-gray-200 font-semibold text-gray-900 sticky left-0 z-10 bg-slate-100" style={{ width: 90, minWidth: 90 }}>Operation</td>
                {grid.dates.map((d) => (
                  <td key={d} className="px-1 py-1 border border-gray-200 text-center font-mono font-semibold text-gray-900 bg-slate-100">
                    {grid.dailyLedger[d].operation ? formatMins(grid.dailyLedger[d].operation) : ''}
                  </td>
                ))}
              </tr>
              <tr className="bg-slate-100">
                <td className="px-2 py-1 border border-gray-200 font-semibold text-gray-900 sticky left-0 z-10 bg-slate-100" style={{ width: 90, minWidth: 90 }}>Admin</td>
                {grid.dates.map((d) => (
                  <td key={d} className="px-1 py-1 border border-gray-200 text-center font-mono font-semibold text-gray-900 bg-slate-100">
                    {grid.dailyLedger[d].admin ? formatMins(grid.dailyLedger[d].admin) : ''}
                  </td>
                ))}
              </tr>
              <tr className="bg-slate-300">
                <td className="px-2 py-1 border border-gray-400 font-bold text-gray-900 sticky left-0 z-10 bg-slate-300" style={{ width: 90, minWidth: 90 }}>Worked</td>
                {grid.dates.map((d) => (
                  <td key={d} className="px-1 py-1 border border-gray-400 text-center font-mono font-bold text-gray-900 bg-slate-300">
                    {grid.dailyLedger[d].workedMins ? formatMins(grid.dailyLedger[d].workedMins) : ''}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      {markerDay !== null && markerDuties.length > 0 && (
        <RequestCorrectionLauncher duties={markerDuties} onClose={closeLauncher} />
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <TotalCard label="McDo"     value={formatMins(totals.bucketMins.mcdo)}      color="bg-blue-50 border-blue-200 text-blue-900" />
        <TotalCard label="Operation" value={formatMins(totals.bucketMins.operation)} color="bg-indigo-50 border-indigo-200 text-indigo-900" />
        <TotalCard label="Admin"     value={formatMins(totals.bucketMins.admin)}     color="bg-amber-50 border-amber-200 text-amber-900" />
        <TotalCard label="Worked"    value={formatMins(totals.workedMins)}           color="bg-slate-900 border-slate-900 text-white" />
      </div>

      {(refusal || refusalOnDuty) && (
        <SubmitRefusalPanel duties={refusal ?? []} onDutyNow={refusalOnDuty} gridDates={grid.dates} />
      )}

      {!locked && (
        <SubmitForApproval
          openDutyCount={totals.openDutyCount}
          onDutyNowAt={grid.ledger.onDutyNow?.at ?? null}
          opensOn={submitOpensOn}
          periodStart={periodStart}
          periodEnd={periodEnd}
          isPending={isPending}
          onConfirm={handleSubmitForApproval}
        />
      )}

      <Legend />

      {dialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-5 space-y-3">
            <h3 className="text-base font-semibold text-gray-900">Override cell</h3>
            <p className="text-xs text-gray-500">
              {dialog.date}
              {dialog.current && (
                <> · current: <span className="font-mono">{dialog.current.label}</span></>
              )}
            </p>
            <label className="block">
              <span className="text-xs font-medium text-gray-700 uppercase tracking-wide">New label</span>
              <input
                type="text"
                value={overrideValue}
                onChange={(e) => setOverrideValue(e.target.value)}
                maxLength={20}
                className={cn('mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_ALWAYS)}
                autoFocus
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs font-medium text-gray-700 uppercase tracking-wide">Start time</span>
                <input
                  type="time"
                  step={3600}
                  value={overrideStart}
                  onChange={(e) => setOverrideStart(e.target.value)}
                  className={cn('mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_ALWAYS)}
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-gray-700 uppercase tracking-wide">End time</span>
                <input
                  type="time"
                  step={3600}
                  value={overrideEnd}
                  onChange={(e) => setOverrideEnd(e.target.value)}
                  className={cn('mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_ALWAYS)}
                />
              </label>
            </div>
            <p className="text-[11px] text-gray-400">
              Spans more than one hour will auto-merge as a single block on the grid.
            </p>
            <label className="block">
              <span className="text-xs font-medium text-gray-700 uppercase tracking-wide">Reason *</span>
              <Textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="mt-1 w-full"
                placeholder="Why is this cell being overridden?"
              />
            </label>
            <div className="flex gap-2 justify-end pt-1">
              <button
                type="button"
                onClick={() => setDialog(null)}
                className={cn('text-sm rounded-lg px-3 py-2 bg-gray-100 text-gray-700 hover:bg-gray-200', TAP_ALWAYS)}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={isPending || !overrideValue.trim() || !reason.trim() || overrideEnd <= overrideStart}
                className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50', TAP_ALWAYS)}
              >
                {isPending ? 'Saving…' : 'Save override'}
              </button>
            </div>
          </div>
        </div>
      )}

      {reviewDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-5 space-y-3">
            <h3 className="text-base font-semibold text-gray-900">Cover-up pay status</h3>
            <p className="text-xs text-gray-500">{reviewDialog.label}</p>
            <div className="space-y-1.5">
              {COVERUP_PAY_STATUSES.map((s) => {
                const checked = reviewStatus === s
                return (
                  <label
                    key={s}
                    className={cn(
                      'flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-colors border text-sm',
                      checked ? 'bg-blue-50 border-blue-200 text-blue-800' : 'bg-gray-50 border-gray-200 text-gray-700',
                    )}
                  >
                    <input
                      type="radio"
                      name="coverup-pay"
                      checked={checked}
                      onChange={() => setReviewStatus(s)}
                      className="sr-only"
                    />
                    <span
                      className={cn(
                        'flex-shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center transition-colors',
                        checked ? 'border-blue-500' : 'border-gray-300 bg-white',
                      )}
                    >
                      {checked && <span className="w-2.5 h-2.5 rounded-full bg-blue-500" />}
                    </span>
                    {COVERUP_PAY_LABELS[s]}
                  </label>
                )
              })}
            </div>
            <label className="block">
              <span className="text-xs font-medium text-gray-700 uppercase tracking-wide">Notes</span>
              <Textarea
                value={reviewNotes}
                onChange={(e) => setReviewNotes(e.target.value)}
                className="mt-1 w-full"
                placeholder="Notes (optional)"
                rows={2}
              />
            </label>
            <div className="flex gap-2 justify-end pt-1">
              <button
                type="button"
                onClick={() => setReviewDialog(null)}
                className={cn('text-sm rounded-lg px-3 py-2 bg-gray-100 text-gray-700 hover:bg-gray-200', TAP_ALWAYS)}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveReview}
                disabled={isPending}
                className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50', TAP_ALWAYS)}
              >
                {isPending ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function TotalCard({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div className={`rounded-xl border px-4 py-3 flex flex-col justify-between min-h-[76px] ${color}`}>
      <span className="text-2xl font-bold tabular-nums">{value}</span>
      <p className="text-[11px] font-semibold mt-1 opacity-80 uppercase tracking-wider">{label}</p>
    </div>
  )
}

function Legend() {
  const items: { label: string; source: keyof typeof SOURCE_COLOR }[] = [
    { label: 'Sound-off',       source: 'soundoff' },
    { label: 'Inspection (SP)', source: 'inspection_sp' },
    { label: 'Inspection (Det)', source: 'inspection_det' },
    { label: 'Other activity',  source: 'other_activity' },
    { label: 'Incident',        source: 'incident' },
    { label: 'Cover-up (guard duty)', source: 'coverup' },
    { label: 'Day-off',         source: 'dayoff' },
    { label: 'Override',        source: 'override' },
  ]
  return (
    <div className="flex flex-wrap gap-2 text-[11px] text-gray-600">
      {items.map((i) => (
        <span key={i.source} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-200 ${SOURCE_COLOR[i.source]}`}>
          <span className="w-2 h-2 rounded-full bg-current opacity-60" />
          {i.label}
        </span>
      ))}
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-200 bg-emerald-50/60 text-gray-600">
        <span className="w-2 h-2 rounded-full bg-emerald-300" />
        Duty window (tinted — empty tinted cells are idle time)
      </span>
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-200 bg-white text-gray-600">
        <span className="w-2 h-2 rounded-full bg-amber-500" />
        Worked on a day-off (counts as regular hours)
      </span>
    </div>
  )
}
