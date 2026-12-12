'use client'

import { useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import type { Cell, CellSlot, PayrollGrid } from '@/lib/sa-payroll/grid-builder'
import GridLegend from '@/components/sa-payroll/GridLegend'
import DayFlagDot from '@/components/sa-payroll/DayFlagDot'
import {
  OFF_DUTY_CLASS,
  ON_DUTY_EMPTY_CLASS,
  SOURCE_COLOR,
  SOURCE_RECORD_NOUN,
} from '@/lib/sa-payroll/source-style'
import { formatMins } from '@/lib/sa-payroll/format'
import { setCoverupReview } from '@/app/dashboard/reports/securityassistant/payroll/actions'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import {
  COVERUP_PAY_LABELS,
  COVERUP_PAY_STATUSES,
  type CoverupPayStatus,
  type CoverupReview,
} from '@/lib/sa-payroll/coverup-reviews'

interface Props {
  grid: PayrollGrid
  payrollDmcId: string
  coverupReviews: Record<string, CoverupReview>
  canReviewCoverups: boolean
  /** `/dashboard/reports/admin/sa-payroll/<dmc>/day`: when set, each day header links to its day-review page. */
  dayHrefBase?: string
  /** Per period day, the VIEWER's own tick state; an object shows the "Reviewed by me" row, null/absent shows none. */
  dayReviewStates?: Record<string, 'current' | 'stale' | 'none'> | null
  /** Open admin day flags (date -> note), for the header dot. */
  flaggedDates?: Record<string, string>
}

function fmtDay(iso: string) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    weekday: 'short', timeZone: 'UTC',
  }).toUpperCase()
}
function fmtDateShort(iso: string) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'numeric', day: 'numeric', timeZone: 'UTC',
  })
}

// Visible keyboard focus for the record links (the cells are dense, so a ring
// inset keeps it inside the cell instead of bleeding into its neighbours).
const LINK_FOCUS =
  'rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-inset'

// A link's accessible name carries WHAT it opens and that it leaves the page.
function linkName(slot: CellSlot): string {
  return `Open ${SOURCE_RECORD_NOUN[slot.source]}: ${slot.label}, opens in new tab`
}

// Cells merge down adjacent hours when their primary event AND stacked extra
// match. The source URL is per-RECORD, so a merged block is always exactly one
// record and its single link is unambiguous; two different records that happen
// to share a label (same store inspected twice in a row) stay separate blocks,
// each with its own link, instead of one block silently hiding the second.
function cellMergeKey(c: NonNullable<Cell>): string {
  const e = c.extra
  return [
    c.source, c.label, c.sourceUrl ?? '',
    e ? `${e.source}|${e.label}|${e.sourceUrl ?? ''}` : '',
  ].join('|')
}

const PAY_CHIP: Record<CoverupPayStatus, string> = {
  via_guard_payroll: 'bg-gray-200 text-gray-700',
  needs_adjustment: 'bg-red-100 text-red-800',
  resolved: 'bg-emerald-100 text-emerald-800',
}

export default function ReadOnlyGrid({ grid, payrollDmcId, coverupReviews, canReviewCoverups, dayHrefBase, dayReviewStates, flaggedDates }: Props) {
  const [isPending, startTransition] = useTransition()
  const [msg, setMsg] = useState<string | null>(null)
  const [reviewDialog, setReviewDialog] = useState<null | { dtrEntryId: string; label: string; scopeKey?: string }>(null)
  const [reviewStatus, setReviewStatus] = useState<CoverupPayStatus>('via_guard_payroll')
  const [reviewNotes, setReviewNotes] = useState('')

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
        payrollDmcId,
      })
      setMsg(res.error ?? 'Cover-up review saved.')
      if (!res.error) setReviewDialog(null)
    })
  }

  const dayOffWorkedDates = new Set(
    grid.ledger.dayOffs
      .map((o) => o.workDate)
      .filter((d) => (grid.dailyLedger[d]?.workedMins ?? 0) > 0),
  )

  const cellPlan = useMemo(() => {
    const plan: Record<string, Record<string, { skip: boolean; rowSpan: number }>> = {}
    for (const d of grid.dates) {
      plan[d] = {}
      let i = 0
      while (i < grid.hours.length) {
        const h = grid.hours[i]
        const c = grid.cells[d][h]
        if (!c) { plan[d][h] = { skip: false, rowSpan: 1 }; i++; continue }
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
        for (let k = i + 1; k < j; k++) plan[d][grid.hours[k]] = { skip: true, rowSpan: 1 }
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

      <GridLegend />

      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
      <div className="overflow-x-auto">
        <table className="text-[11px] border-collapse w-full" style={{ tableLayout: 'fixed' }}>
          <thead>
            <tr className="bg-slate-900 text-white">
              <th className="px-2 py-2 border border-slate-700 text-left whitespace-nowrap sticky left-0 z-20 bg-slate-900" style={{ width: 90, minWidth: 90 }}>Hour</th>
              {grid.dates.map((d) => (
                <th key={d} className="px-1 py-2 border border-slate-700 font-semibold text-center whitespace-nowrap" style={{ minWidth: 60 }}>
                  <div className="flex items-center justify-center gap-1">
                    {/* tap-ok: dense grid header cell, the date text is the link (same call as the record links below) */}
                    {dayHrefBase ? <Link href={`${dayHrefBase}/${d}`} className={`${LINK_FOCUS} text-white underline decoration-dotted underline-offset-2 hover:decoration-solid`}>{fmtDateShort(d)}</Link> : fmtDateShort(d)}
                    {dayOffWorkedDates.has(d) && (
                      <span
                        title={`Worked on a day-off — ${formatMins(grid.dailyLedger[d].workedMins)} folded into regular hours`}
                        className="inline-block w-2 h-2 rounded-full bg-amber-500"
                      />
                    )}
                    {flaggedDates?.[d] !== undefined && <DayFlagDot note={flaggedDates[d]} />}
                  </div>
                  <div className="text-[10px] font-normal opacity-80">{fmtDay(d)}</div>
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
                    const c = grid.cells[d][h]
                    const shaded = grid.shading[d]?.[h] === 'duty'
                    const color = c
                      ? SOURCE_COLOR[c.source]
                      : shaded
                        ? ON_DUTY_EMPTY_CLASS
                        : OFF_DUTY_CLASS
                    const mergedSuffix = info.rowSpan > 1 ? `  ·  ${info.rowSpan}hrs` : ''
                    const primaryTip = c
                      ? (c.tooltip ? `${c.tooltip}${mergedSuffix}` : `${c.label} (${c.source})${mergedSuffix}`)
                      : ''
                    const extraTip = c?.extra
                      ? `\n\n— Also at this hour —\n${c.extra.tooltip ?? `${c.extra.label} (${c.extra.source})`}`
                      : ''
                    const tipText = primaryTip + extraTip
                    return (
                      <td
                        key={d + h}
                        rowSpan={info.rowSpan}
                        className={`border border-gray-200 text-center align-middle relative group ${color}`}
                        title={tipText}
                        style={c?.source === 'coverup' ? {
                          backgroundImage:
                            'repeating-linear-gradient(45deg, transparent, transparent 6px, rgba(217, 119, 6, 0.12) 6px, rgba(217, 119, 6, 0.12) 12px)',
                        } : undefined}
                      >
                        {c?.sourceUrl ? (
                          // tap-ok: the record link inside a dense hour-ledger cell — same
                          // call as the SA's own PayrollGrid link (it declines `TAP_MD`: a
                          // 44px floor on every event row takes the grid to ~2.4x on a phone).
                          // This is a desktop review surface; the link fills the cell width.
                          <a
                            href={c.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={linkName(c)}
                            className={`block w-full px-1.5 py-0.5 font-mono text-[11px] break-words whitespace-normal ${LINK_FOCUS}`}
                          >
                            {c.label}
                          </a>
                        ) : (
                          <span className="inline-block px-1.5 py-0.5 font-mono text-[11px]">
                            {c?.label ?? ''}
                          </span>
                        )}
                        {c?.source === 'coverup' && c.coverupDtrEntryId && (() => {
                          const dtrEntryId = c.coverupDtrEntryId
                          const status = coverupReviews[dtrEntryId]?.payStatus ?? 'via_guard_payroll'
                          return (
                            <button
                              type="button"
                              disabled={!canReviewCoverups}
                              onClick={(e) => {
                                e.stopPropagation()
                                openReviewDialog(dtrEntryId, c.label, c.coverupScopeKey)
                              }}
                              className={cn(
                                `mt-0.5 mx-auto block w-fit rounded px-1 py-px text-[10px] leading-tight font-medium ${PAY_CHIP[status]} ${canReviewCoverups ? 'cursor-pointer hover:opacity-80' : 'cursor-default'}`,
                                TAP_MD,
                              )}
                              title={canReviewCoverups ? 'Set cover-up pay status' : COVERUP_PAY_LABELS[status]}
                            >
                              {COVERUP_PAY_LABELS[status]}
                            </button>
                          )
                        })()}
                        {c?.extra && (
                          <div
                            className={`block w-full px-1.5 py-0.5 text-[10px] leading-tight break-words whitespace-normal border-t border-current/20 ${SOURCE_COLOR[c.extra.source] ?? ''}`}
                          >
                            {c.extra.sourceUrl ? (
                              // tap-ok: the stacked "extra" record link, one div deeper in the
                              // same cell — same reasoning as the primary link above.
                              <a
                                href={c.extra.sourceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={linkName(c.extra)}
                                className={LINK_FOCUS}
                              >
                                {c.extra.label}
                              </a>
                            ) : (
                              c.extra.label
                            )}
                          </div>
                        )}
                        {c && (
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
              <td className="px-2 py-1 border border-gray-200 font-semibold text-gray-900 sticky left-0 z-10 bg-slate-100" style={{ width: 90, minWidth: 90 }}>McDo</td>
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
            {dayReviewStates && dayHrefBase && (
              <tr className="bg-white">
                <td className="px-2 py-1 border border-gray-200 font-semibold text-gray-900 sticky left-0 z-10 bg-white" style={{ width: 90, minWidth: 90 }}>Reviewed by me</td>
                {grid.dates.map((d) => {
                  const s = dayReviewStates[d] ?? 'none'
                  const label = s === 'current' ? 'Reviewed by you' : s === 'stale' ? 'Changed since you ticked' : 'Not reviewed'
                  return (
                    <td key={d} className="px-1 py-1 border border-gray-200 text-center">
                      {/* tap-ok: dense review row inside the scrolling grid, same call as the record links above */}
                      <Link href={`${dayHrefBase}/${d}`} className={`block w-full min-h-[1.25rem] px-1.5 py-0.5 ${LINK_FOCUS} ${s === 'current' ? 'text-green-700' : s === 'stale' ? 'text-amber-600' : 'text-gray-400'}`}>
                        <span aria-hidden="true">{s === 'current' ? '✓' : s === 'stale' ? '⚠' : ''}</span>
                        <span className="sr-only">{label}, {fmtDateShort(d)}</span>
                      </Link>
                    </td>
                  )
                })}
              </tr>
            )}
          </tbody>
        </table>
      </div>
      </div>

      {reviewDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-5 space-y-3">
            <h3 className="text-base font-semibold text-gray-900">Cover-up pay status</h3>
            <p className="text-xs text-gray-500">{reviewDialog.label}</p>
            <div className="space-y-1.5">
              {COVERUP_PAY_STATUSES.map((s) => (
                <label key={s} className={cn('flex items-center gap-2 text-sm text-gray-800', TAP_MD)}>
                  {/* tap-ok: the 44px box is the wrapping <label>, not the ~16px radio glyph */}
                  <input
                    type="radio"
                    name="coverup-pay"
                    checked={reviewStatus === s}
                    onChange={() => setReviewStatus(s)}
                  />
                  {COVERUP_PAY_LABELS[s]}
                </label>
              ))}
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
                className={cn('text-sm rounded-lg px-3 py-2 bg-gray-100 text-gray-700 hover:bg-gray-200', TAP_MD)}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveReview}
                disabled={isPending}
                className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50', TAP_MD)}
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
