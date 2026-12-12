'use client'

// app/dashboard/admin/deployment/guard-movement/calendar/CalendarPageClient.tsx
//
// Client orchestrator for the Guard Movement Calendar (spec 2026-07-10):
//   - one controls row: period chips (server refetch), guard/detachment
//     pickers + types popover (client-side filters), CSV export
//   - summary strip (total + top 3 types)
//   - the guard×day CalendarGrid (duration bars, clickable headers/cells)
//   - the day-detail panel below the grid
//
// Period changes navigate (router.replace + useTransition → chip spinner).
// Guard/det/types filter the already-fetched rows in memory and mirror to
// the URL via history.replaceState so refresh/share preserves the view.

import { useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import PeriodFilterChips from '@/components/PeriodFilterChips'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import CalendarGrid from '@/components/admin/queue-page/CalendarGrid'
import { TERMINAL_MOVEMENT_TYPES } from '@/lib/movements/labels'
import {
  buildCalendarBars,
  countStartsPerDay,
  decodeTypesParam,
  encodeTypesParam,
  fmtShortDate,
  summarizeMovements,
} from '@/lib/movements/calendar'
import type { Row } from '@/lib/movements/types'
import TypesFilterPopover from './TypesFilterPopover'
import CalendarExportButton from './CalendarExportButton'
import DayPanel from './DayPanel'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  rows: Row[]
  days: string[]
  todayIso: string
  start: string
  end: string
  initialGuardId: string
  initialGuardLabel: string
  initialDetId: string
  initialDetLabel: string
  initialTypesParam?: string
  initialSearch?: string
  /** Classification axis — `canEditSection(access, 'deployment')`, computed
   *  once in page.tsx. Only consumer is the day panel's MovementViewSheet,
   *  whose Change Status block is a deployment write. Optional + defaulted
   *  false so a missing prop fails closed. */
  canEdit?: boolean
  /** `canActOnAutoFiledResignation(access)`: whether the day panel's sheet offers actions on a Resignation the nightly run filed. Fails closed. */
  canActOnAutoFiledResignation?: boolean
}

export default function CalendarPageClient({
  rows, days, todayIso, start, end,
  initialGuardId, initialGuardLabel, initialDetId, initialDetLabel, initialTypesParam,
  initialSearch, canEdit = false, canActOnAutoFiledResignation = false,
}: Props) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()

  // Id + display label travel together. The pickers are uncontrolled (they
  // seed internal state from defaultValue/defaultLabel on mount only), so the
  // JSX below remounts them via `key` whenever the selection changes
  // (established pattern — SubjectHomePicker / FilterBar) and feeds the
  // remount the CURRENT selection. The label must ride along in state because
  // EmployeePicker/DetachmentPicker do not self-resolve labels — a set
  // defaultValue with an empty defaultLabel renders a permanent "(loading…)".
  const [guardId, setGuardId] = useState(initialGuardId)
  const [guardLabel, setGuardLabel] = useState(initialGuardLabel)
  const [detId, setDetId] = useState(initialDetId)
  const [detLabel, setDetLabel] = useState(initialDetLabel)
  const [offTypes, setOffTypes] = useState<Set<string>>(
    () => decodeTypesParam(initialTypesParam, TERMINAL_MOVEMENT_TYPES),
  )
  const [nameQuery, setNameQuery] = useState(initialSearch ?? '')
  const [selectedDay, setSelectedDay] = useState<string | null>(null)

  // ── URL sync ──────────────────────────────────────────────────────────────

  /** Set/delete guard, det, types, and q on the given params — shared between
   *  the shallow history sync and the server-nav period change. */
  function applyFilterParams(
    params: URLSearchParams,
    guard: string,
    det: string,
    off: Set<string>,
    q: string,
  ): URLSearchParams {
    const typesParam = encodeTypesParam(off, TERMINAL_MOVEMENT_TYPES)
    if (guard) params.set('guard', guard); else params.delete('guard')
    if (det) params.set('det', det); else params.delete('det')
    if (typesParam !== null) params.set('types', typesParam); else params.delete('types')
    if (q) params.set('q', q); else params.delete('q')
    return params
  }

  /** Mirror the client-side filters into the URL without a server nav. */
  function syncUrl(next: { guard?: string; det?: string; off?: Set<string>; q?: string }) {
    const params = new URLSearchParams(window.location.search)
    params.set('start', start)
    params.set('end', end)
    applyFilterParams(
      params,
      next.guard ?? guardId,
      next.det ?? detId,
      next.off ?? offTypes,
      next.q ?? nameQuery,
    )
    window.history.replaceState(null, '', `?${params.toString()}`)
  }

  /** Period changes refetch server-side; carry the client filters along. */
  function onPeriodChange(nextStart: string, nextEnd: string) {
    if (!nextStart || !nextEnd) return
    const params = new URLSearchParams()
    params.set('start', nextStart)
    params.set('end', nextEnd)
    applyFilterParams(params, guardId, detId, offTypes, nameQuery)
    startTransition(() => {
      router.replace(`?${params.toString()}`, { scroll: false })
    })
  }

  // ── Client-side filtering ─────────────────────────────────────────────────

  const trimmedQuery = nameQuery.trim().toLowerCase()

  const visibleRows = useMemo(
    () =>
      rows.filter(
        (r) =>
          !offTypes.has(r.movement_type) &&
          (!guardId || r.guard_id === guardId) &&
          (!detId || r.detachment_id === detId) &&
          (!trimmedQuery ||
            r.guard_name.toLowerCase().includes(trimmedQuery) ||
            r.guard_code.toLowerCase().includes(trimmedQuery)),
      ),
    [rows, offTypes, guardId, detId, trimmedQuery],
  )

  const gridRows = useMemo(() => {
    // One row per guard with ≥1 visible movement; sublabel = the guard's most
    // recent in-window movement's detachment. Sorted A–Z by full name.
    const byGuard = new Map<string, { id: string; label: string; sublabel: string; href: string }>()
    const byDateAsc = [...visibleRows].sort((a, b) => a.effective_date.localeCompare(b.effective_date))
    for (const r of byDateAsc) {
      byGuard.set(r.guard_id, {
        id: r.guard_id,
        label: r.guard_name,
        sublabel: r.detachment_name,
        href: `/dashboard/admin/human-resources/employees/${r.guard_id}`,
      })
    }
    return Array.from(byGuard.values()).sort((a, b) => a.label.localeCompare(b.label))
  }, [visibleRows])

  const bars = useMemo(() => buildCalendarBars(visibleRows, start, end), [visibleRows, start, end])
  const dayBadges = useMemo(() => countStartsPerDay(visibleRows), [visibleRows])
  const summary = useMemo(() => summarizeMovements(visibleRows), [visibleRows])

  const hasClientFilters = !!guardId || !!detId || !!trimmedQuery ||
    encodeTypesParam(offTypes, TERMINAL_MOVEMENT_TYPES) !== null

  // A selected day outside the current window (period changed underneath it)
  // renders nothing useful — treat as unselected.
  const effectiveSelectedDay =
    selectedDay && selectedDay >= start && selectedDay <= end ? selectedDay : null

  function clearClientFilters() {
    setGuardId('')
    setGuardLabel('')
    setDetId('')
    setDetLabel('')
    setOffTypes(new Set(TERMINAL_MOVEMENT_TYPES))
    setNameQuery('')
    syncUrl({ guard: '', det: '', off: new Set(TERMINAL_MOVEMENT_TYPES), q: '' })
  }

  return (
    <div className="space-y-3">
      {/* ── Controls row ── */}
      <div className="flex flex-wrap items-center gap-2">
        <PeriodFilterChips
          periodStart={start}
          periodEnd={end}
          onChange={onPeriodChange}
          isPending={isPending}
          today={todayIso}
        />
        <div className="flex flex-wrap items-center gap-2 md:ml-auto">
          <EmployeePicker
            // Remount whenever the selection changes so the uncontrolled
            // picker resets to the CURRENT selection (e.g. after "Clear
            // filters" empties guardId — without this the picker keeps
            // showing the stale choice).
            key={`guard-${guardId || 'empty'}`}
            name="calendar_guard"
            defaultValue={guardId}
            defaultLabel={guardLabel}
            placeholder="Filter by guard…"
            searchOpts={{ activeOnly: false }}
            onChange={(emp) => {
              const id = emp?.id ?? ''
              setGuardId(id)
              setGuardLabel(emp?.full_name ?? '')
              syncUrl({ guard: id })
            }}
            className="w-56"
          />
          <DetachmentPicker
            key={`det-${detId || 'empty'}`}
            name="calendar_det"
            defaultValue={detId}
            defaultLabel={detLabel}
            placeholder="Filter by detachment…"
            searchOpts={{ activeOnly: false }}
            recentKey="gm-filter"
            onChange={(det) => {
              const id = det?.id ?? ''
              setDetId(id)
              setDetLabel(det?.name ?? '')
              syncUrl({ det: id })
            }}
            className="w-56"
          />
          <div className="relative w-48">
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400"
              fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
            </svg>
            <input
              type="search"
              placeholder="Search name or code…"
              aria-label="Search by guard name or code"
              value={nameQuery}
              onChange={(e) => {
                const next = e.currentTarget.value
                setNameQuery(next)
                syncUrl({ q: next })
              }}
              className={cn(TAP_MD, 'h-10 w-full rounded border border-gray-300 pl-8 pr-8 text-base md:text-sm [&::-webkit-search-cancel-button]:appearance-none')}
            />
            {nameQuery ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setNameQuery('')
                  syncUrl({ q: '' })
                }}
                className={cn(TAP_ICON_MD, 'absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center justify-center rounded text-gray-400 hover:text-gray-600')}
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            ) : null}
          </div>
          <TypesFilterPopover
            offTypes={offTypes}
            onChange={(next) => {
              setOffTypes(next)
              syncUrl({ off: next })
            }}
          />
          <CalendarExportButton rows={visibleRows} start={start} end={end} />
        </div>
      </div>

      {/* ── Summary strip ── */}
      {summary.total > 0 && (
        <p className="text-sm text-gray-600">
          <span className="font-semibold text-gray-900">{summary.total}</span> movement{summary.total === 1 ? '' : 's'}
          {summary.top.map((t) => (
            <span key={t.type}>
              {' · '}
              {t.count} {t.label}
            </span>
          ))}
        </p>
      )}

      {/* ── Grid / empty state ── */}
      {gridRows.length === 0 ? (
        <div className="rounded-lg border border-gray-200 bg-white px-4 py-12 text-center">
          <p className="text-sm font-medium text-gray-700">
            No movements between {fmtShortDate(start)} – {fmtShortDate(end)}
          </p>
          <p className="mt-1 text-xs text-gray-500">
            Try widening the period{hasClientFilters ? ' or clearing the filters' : ''}.
          </p>
          {hasClientFilters && (
            <button
              type="button"
              onClick={clearClientFilters}
              className={cn(TAP_MD, 'mt-3 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50')}
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <CalendarGrid
          rowAxis="guards"
          rows={gridRows}
          days={days}
          bars={bars}
          todayIso={todayIso}
          cellSize={26}
          showWeekday
          onDayClick={(iso) => setSelectedDay(iso)}
          onCellClick={(iso) => setSelectedDay(iso)}
          dayBadges={dayBadges}
          selectedDayIso={effectiveSelectedDay ?? undefined}
        />
      )}

      {/* ── Day panel ── */}
      {effectiveSelectedDay && (
        <DayPanel
          dayIso={effectiveSelectedDay}
          rows={visibleRows}
          canEdit={canEdit}
          canActOnAutoFiledResignation={canActOnAutoFiledResignation}
          onClose={() => setSelectedDay(null)}
        />
      )}
    </div>
  )
}
