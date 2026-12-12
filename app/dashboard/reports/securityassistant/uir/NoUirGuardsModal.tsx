'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { TAP_MD, TAP_ICON_MD, TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { NO_UIR_MAX_DAYS, type NoUirDayRow, type NoUirShortfallRow, type NoUirShortWindow } from '@/lib/uir/queue-filters'
import MissedDaysMonthGrid from '@/components/uir/MissedDaysMonthGrid'
import { dayMonthYmd } from '@/lib/datetime/day-month-pht'
import type { UirSectionKey } from '@/lib/uir/sections'
import { DUTY_DAY_RULE_TEXT } from '@/lib/uir/duty-day-note'
import { CoveringViewOnlyBadge } from './CoveringViewOnlyBadge'
import { canOpenGuardDeviations, NO_DEVIATIONS_ACCESS, type DeviationsLinkAccess } from '@/lib/uir/deviations-link'

const PAGE_SIZE_OPTIONS = [5, 10, 25, 50, 100] as const
const DEFAULT_PAGE_SIZE = 10

/** Fixed retry text for a failed shortfall read (never the exception text). */
export const NO_UIR_LOAD_FAILED_TEXT = `Couldn't load this list. Refresh to try again.`
/** Legend under the calendar. */
export const CALENDAR_LEGEND_TEXT = '✓ 2+ UIRs · 1 = one UIR · 0 = none · blank = no duty or not counted yet'
export const NO_UIR_INVALID_RANGE_TEXT = 'Start date is after end date'
export const TODAY_NOT_COUNTED_TEXT = `Today isn't counted until the day ends (a night shift's day closes at 8 AM)`

/**
 * Drill-down for the "No UIR" tally card. One row per guard with at least one lacking duty day in the window
 * (`uir_shortfall_by_guard`, aggregated in SQL): "0 UIR days" are days with no UIR at all, "1 of 2 days" days with one.
 * The title count and the card count are the guards with a 0-UIR day; the checkbox adds the guards with only 1-of-2 days.
 */
export default function NoUirGuardsModal({
  open,
  onClose,
  guards,
  sectionKey,
  view = 'list',
  onViewChange,
  byDay = null,
  dayList = null,
  onPickDay,
  guardNamesById,
  detachmentNamesById,
  storeToSaName,
  detachmentToSaName,
  window: win,
  error,
  deviationsAccess = NO_DEVIATIONS_ACCESS,
}: {
  open: boolean
  onClose: () => void
  guards: NoUirShortfallRow[]
  sectionKey: UirSectionKey
  /** List (one row per guard) or the team Calendar. Server-read (`nuview`): the parent navigates. */
  view?: 'list' | 'calendar'
  onViewChange?: (view: 'list' | 'calendar') => void
  /** Per-day counts for the calendar (null = not loaded / not the calendar view). `error` = the read failed. */
  byDay?: { rows: NoUirDayRow[]; error: boolean } | null
  /** The list for the day picked on the calendar; replaces the whole-period list while set. */
  dayList?: { day: string; rows: NoUirShortfallRow[]; error: boolean } | null
  /** A day picked on the calendar, or null for "Show whole period". */
  onPickDay?: (day: string | null) => void
  guardNamesById: Record<string, string>
  detachmentNamesById: Record<string, string>
  storeToSaName: Record<string, string>
  detachmentToSaName: Record<string, string>
  window: NoUirShortWindow
  error: boolean
  /** Who can open a guard's Deviations page; anyone it excludes gets the UIR history link instead (never a link that only redirects). */
  deviationsAccess?: DeviationsLinkAccess
}) {
  // A picked day shows ITS guards (none AND one, never hidden); otherwise the whole period.
  const listGuards = dayList ? dayList.rows : guards
  const zeroGuards = useMemo(() => listGuards.filter((g) => g.zero_days > 0), [listGuards])
  const oneOnlyGuards = useMemo(() => listGuards.filter((g) => g.zero_days === 0 && g.one_days > 0), [listGuards])
  const calendarView = view === 'calendar'

  // The checkbox starts ON only when it would otherwise open an empty list (1-of-2-only guards, nobody with a 0-UIR day).
  // `choice` is the viewer's own tick; it resets whenever the modal reopens or the list changes.
  const [choice, setChoice] = useState<boolean | null>(null)
  useEffect(() => { if (open) setChoice(null) }, [open, listGuards])
  const showOneOnly = !!dayList || (choice ?? (zeroGuards.length === 0 && oneOnlyGuards.length > 0))

  const rows = useMemo(() => {
    const list = showOneOnly ? [...zeroGuards, ...oneOnlyGuards] : zeroGuards
    const name = (id: string) => guardNamesById[id] ?? ''
    return [...list].sort((a, b) =>
      b.zero_days - a.zero_days
      || b.one_days - a.one_days
      || b.last_missed_date.localeCompare(a.last_missed_date)
      || name(a.guard_id).localeCompare(name(b.guard_id))
      || a.guard_id.localeCompare(b.guard_id))
  }, [showOneOnly, zeroGuards, oneOnlyGuards, guardNamesById])

  // Same pagination defaults as the main UIR queue tables for consistency.
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  // Back to page 1 whenever the visible list changes (filter/period change or the checkbox, even while the modal is open).
  useEffect(() => { setPage(1) }, [rows])
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize))
  useEffect(() => {
    if (page > totalPages) setPage(totalPages)
  }, [page, totalPages])
  const pageStart = (page - 1) * pageSize
  const visibleGuards = rows.slice(pageStart, pageStart + pageSize)

  const daysHref = (guardId: string) =>
    `/dashboard/employees/${guardId}/deviations?periodStart=${win.from}&periodEnd=${win.to}`
  // Same scope as this modal (requireSaOrAdmin), so it opens for every guard listed here.
  const historyHref = (guardId: string) => `/dashboard/reports/securityassistant/uir/guards/${guardId}/history`
  // The guard's month calendar, in this section, opened on the month of their last missed day.
  const calendarHref = (g: NoUirShortfallRow) => `${historyHref(g.guard_id)}?section=${sectionKey}&month=${g.last_missed_date.slice(0, 7)}`
  const byDayMap = useMemo(() => new Map((byDay?.rows ?? []).map((r) => [r.report_date, r])), [byDay])

  const periodLabel = (
    <>
      {win.isDefault ? (win.previousMonth ? 'Last month' : 'This month') : 'Period'}{' ('}
      <PhtDate ymd={win.from} />{' – '}<PhtDate ymd={win.to} />{')'}
      {win.isDefault ? ' · pick a period above for a longer range' : ''}
      {' · matches the current store / SA filters'}
    </>
  )

  let body
  if (win.invalid) {
    body = <p role="alert" className="text-sm text-amber-800 px-1 py-4">{NO_UIR_INVALID_RANGE_TEXT}</p>
  } else if (error) {
    body = <p role="alert" className="text-sm text-amber-800 px-1 py-4">{NO_UIR_LOAD_FAILED_TEXT}</p>
  } else if (win.empty) {
    body = <p className="text-sm text-gray-500 px-1 py-4">{TODAY_NOT_COUNTED_TEXT}. There is nothing to count in this period yet.</p>
  } else if (calendarView && (byDay?.error ?? false)) {
    body = <p role="alert" className="text-sm text-amber-800 px-1 py-4">{NO_UIR_LOAD_FAILED_TEXT}</p>
  } else if (calendarView && !dayList) {
    body = (
      <div className="space-y-2 px-1 py-2">
        <div className="max-h-[50dvh] overflow-y-auto -mx-6 px-6 border-y border-gray-100">
          <MissedDaysMonthGrid from={win.from} to={win.to} lastCountable={win.to} days={byDayMap} mode="team" onPick={(d) => onPickDay?.(d)} />
        </div>
        <p className="text-[11px] text-gray-500">{CALENDAR_LEGEND_TEXT}. Each cell shows guards with none · guards with one.</p>
      </div>
    )
  } else if (dayList?.error) {
    body = <p role="alert" className="text-sm text-amber-800 px-1 py-4">{NO_UIR_LOAD_FAILED_TEXT}</p>
  } else if (rows.length === 0) {
    body = <p className="text-sm text-gray-500 px-1 py-4">No guards in scope missed UIRs in this period.</p>
  } else {
    body = (
      <>
        <div className="max-h-[50dvh] overflow-y-auto -mx-6 px-6 border-y border-gray-100">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs text-gray-600 sticky top-0">
              <tr>
                <th className="px-2 sm:px-3 py-2 text-left font-medium">Guard</th>
                <th className="hidden md:table-cell px-3 py-2 text-left font-medium">Detachment</th>
                <th className="hidden lg:table-cell px-3 py-2 text-left font-medium">SA</th>
                <th className="px-2 sm:px-3 py-2 text-right font-medium">0 UIR days</th>
                <th className="px-2 sm:px-3 py-2 text-right font-medium">1 of 2 days</th>
                <th className="px-2 sm:px-3 py-2 text-left font-medium">Last day missed</th>
                <th className="px-2 sm:px-3 py-2 text-left font-medium"><span className="sr-only">Calendar</span></th>
              </tr>
            </thead>
            <tbody>
              {visibleGuards.map((g) => {
                const detName = g.last_detachment_id ? (detachmentNamesById[g.last_detachment_id] ?? '—') : '—'
                const saName = (g.last_detachment_id && detachmentToSaName[g.last_detachment_id])
                  ?? (g.last_store_id && storeToSaName[g.last_store_id])
                  ?? '—'
                return (
                  <tr key={g.guard_id} className="border-t border-gray-100">
                    <td className="px-2 sm:px-3 py-2 align-top">
                      {/* The drill-down dialog is `w-[95vw]` and its table has no card
                          view, so a phone taps these links and nothing coarser — the
                          `<tr>` here carries no handler. `TAP_MD` + the inline-box
                          triple: a bare inline anchor ignores min-height (#1023), so
                          `inline-flex items-center` gives it a box and `md:inline`
                          takes it back above `md`. */}
                      <Link
                        href={historyHref(g.guard_id)}
                        className={`font-medium text-blue-600 hover:underline inline-flex items-center md:inline break-words ${TAP_MD}`}
                      >
                        {guardNamesById[g.guard_id] ?? 'Unknown guard'}
                      </Link>
                      {g.view_only && <CoveringViewOnlyBadge />}
                      <div className="md:hidden text-xs text-gray-500 break-words">{detName}</div>
                      <div className="lg:hidden text-xs text-gray-400 break-words">SA: {saName}</div>
                      <div>
                        {/* The guard's own Deviations page on the SAME window, so its Lacking rows reconcile with these counts. That page
                            redirects an SA whose direct detachments do not include the guard's home detachment, so only a viewer who can
                            open it gets "See days"; everyone else gets "See UIRs" (the history page shares this modal's scope). */}
                        {canOpenGuardDeviations(deviationsAccess, g.guard_id, g.home_detachment_id) ? (
                          <Link
                            href={daysHref(g.guard_id)}
                            className={`text-xs text-blue-600 hover:underline inline-flex items-center md:inline ${TAP_MD}`}
                          >
                            See days
                          </Link>
                        ) : (
                          <Link
                            href={historyHref(g.guard_id)}
                            className={`text-xs text-blue-600 hover:underline inline-flex items-center md:inline ${TAP_MD}`}
                          >
                            See UIRs
                          </Link>
                        )}
                      </div>
                    </td>
                    <td className="hidden md:table-cell px-3 py-2 align-top text-gray-700 break-words">{detName}</td>
                    <td className="hidden lg:table-cell px-3 py-2 align-top text-gray-700">{saName}</td>
                    <td className="px-2 sm:px-3 py-2 align-top text-right tabular-nums">
                      <span className="px-2 py-0.5 rounded bg-red-100 text-red-800 text-xs font-semibold">{g.zero_days}</span>
                    </td>
                    <td className="px-2 sm:px-3 py-2 align-top text-right tabular-nums">
                      <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-xs font-semibold">{g.one_days}</span>
                    </td>
                    <td className="px-2 sm:px-3 py-2 align-top text-gray-600"><PhtDate ymd={g.last_missed_date} /></td>
                    <td className="px-2 sm:px-3 py-2 align-top">
                      <Link href={calendarHref(g)} className={`text-xs text-blue-600 hover:underline inline-flex items-center md:inline ${TAP_MD}`}>Calendar</Link>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-3 text-xs text-gray-600">
          <div className="flex items-center gap-3">
            <span>{pageStart + 1}–{Math.min(pageStart + pageSize, rows.length)} of {rows.length}</span>
            <label className="flex items-center gap-1.5">
              <span>Rows per page:</span>
              <select
                value={pageSize}
                onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1) }}
                className={`px-1.5 py-0.5 rounded border border-gray-300 bg-white text-base md:text-xs ${TAP_SELECT_ALWAYS}`}
              >
                {PAGE_SIZE_OPTIONS.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
          </div>
          {totalPages > 1 && (
            <div className="flex items-center gap-1">
              <button onClick={() => setPage(1)} disabled={page === 1}
                className={`inline-flex items-center justify-center px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ICON_MD}`}
                aria-label="First page">«</button>
              <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}
                className={`inline-flex items-center justify-center px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ICON_MD}`}
                aria-label="Previous page">‹</button>
              <span className="px-2 tabular-nums">Page {page} of {totalPages}</span>
              <button onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page === totalPages}
                className={`inline-flex items-center justify-center px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ICON_MD}`}
                aria-label="Next page">›</button>
              <button onClick={() => setPage(totalPages)} disabled={page === totalPages}
                className={`inline-flex items-center justify-center px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ICON_MD}`}
                aria-label="Last page">»</button>
            </div>
          )}
        </div>
      </>
    )
  }

  const showControls = !win.invalid && !error && !win.empty
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl lg:max-w-5xl xl:max-w-6xl w-[95vw]">
        <DialogHeader>
          <DialogTitle>
            {dayList ? `Guards with no UIR on ${dayMonthYmd(dayList.day) ?? dayList.day}` : 'Guards with no UIR'} ({win.invalid || error ? '—' : zeroGuards.length})
          </DialogTitle>
          <DialogDescription className="text-xs text-gray-500 mt-0.5">
            {win.invalid ? NO_UIR_INVALID_RANGE_TEXT : periodLabel}
          </DialogDescription>
          {win.capped && !win.invalid && (
            <p className="text-xs text-amber-700">Showing the last {NO_UIR_MAX_DAYS} days of the range</p>
          )}
          {win.todayExcluded && !win.invalid && (
            <p className="text-xs text-gray-500">{TODAY_NOT_COUNTED_TEXT}</p>
          )}
        </DialogHeader>
        {showControls && onViewChange && (
          <div className="flex flex-wrap items-center gap-2">
            <div role="group" aria-label="View" className="inline-flex rounded-md border border-gray-300 overflow-hidden">
              {(['list', 'calendar'] as const).map((v) => (
                <button key={v} type="button" aria-pressed={view === v} onClick={() => view !== v && onViewChange(v)}
                  className={`px-3 text-sm ${TAP_MD} ${view === v ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}>
                  {v === 'list' ? 'List' : 'Calendar'}
                </button>
              ))}
            </div>
            {dayList && onPickDay && (
              <button type="button" onClick={() => onPickDay(null)} className={`text-sm text-blue-600 hover:underline ${TAP_MD}`}>Show whole period</button>
            )}
          </div>
        )}
        {showControls && !dayList && !calendarView && oneOnlyGuards.length + zeroGuards.length > 0 && (
          <label className={`inline-flex items-center gap-2 text-sm text-gray-700 ${TAP_MD}`}>
            <input
              type="checkbox"
              checked={showOneOnly}
              onChange={(e) => setChoice(e.target.checked)}
              className="h-4 w-4"
            />
            <span>Also show guards with only 1-of-2 days{oneOnlyGuards.length > 0 ? ` (${oneOnlyGuards.length})` : ''}</span>
          </label>
        )}
        {body}
        {showControls && (
          <p className="text-[11px] text-gray-500 px-1">
            {DUTY_DAY_RULE_TEXT} Each day counts once here, even if the
            guard worked two posts or shifts. A guard&apos;s profile lists one &apos;Lacking&apos; row per post or shift, so it can
            show more rows. Compare the same period and stores.
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} className={TAP_ALWAYS}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
