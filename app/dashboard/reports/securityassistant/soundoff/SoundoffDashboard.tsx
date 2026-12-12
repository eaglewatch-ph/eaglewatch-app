'use client'

import { useState, useMemo, useCallback, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { toast } from 'sonner'
import PullToRefresh from '@/components/admin/queue-page/PullToRefresh'
import { SoundoffNewItemsBanner } from './SoundoffNewItemsBanner'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import TamperRiskBadge from '@/components/TamperRiskBadge'
import { computeTamperRisk } from '@/lib/tamper-risk'
import { todayPHT, phtDateOf, diffDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import {
  storeInspectionHref,
  perClientInspectionHrefs,
  INSPECTION_CLIENT_LABEL,
  scoreBand,
  type ScoreBand,
  type InspectionStoreBucket,
} from '@/lib/soundoff/inspection-links'
import { download } from '@/lib/share-or-download'
import { escapeCsvCell } from '@/lib/csv'
import { useRowSelection } from '@/components/admin/bulk/useRowSelection'
import BulkBar, { type BulkBarAction } from '@/components/admin/bulk/BulkBar'
import { softDeleteSoundoffs } from '@/app/dashboard/admin/reports-trash/actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { cn } from '@/lib/utils'
import { bulkDeleteWarnings } from '@/lib/soundoff/sa-duty-timeline'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS, TAP_LG, TAP_SELECT_LG } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const
const DEFAULT_PAGE_SIZE = 10

export interface SoundoffEntry {
  id: string
  sa_id: string
  shift: string
  submitted_at: string
  latitude?: number | null
  longitude?: number | null
  photo_url?: string | null
  status?: string | null
  submitted_by?: string | null
  sa: { full_name: string | null; area: string | null } | null
}

export interface PairedRow {
  start: SoundoffEntry | null
  end: SoundoffEntry | null
  missingPriorEnd: boolean
  /** Minutes between the previous duty's End and this Start, when it was a quick
   *  restart (≤ MERGE_MAX_GAP_MINUTES); null otherwise. */
  restartGapMinutes?: number | null
  nextStartTime: string | null
  inspectionCount: number
  // Per-store breakdown of the inspection reports visited during this duty
  // period (legacy reports with no visit date: filed during it) — revealed (collapsed by default) under the "X reports" pill. Each
  // bucket carries the store id + client + (when there's exactly one report)
  // its id + the store's average score, so the breakdown can link straight to
  // the actual report and show a per-store score chip.
  inspectionsByStore: InspectionStoreBucket[]
  // Duty-level average of ALL inspection scores visited this period (mean of
  // every report, not of the per-store means). Null when nothing is scored.
  inspectionAvgScore: number | null
}

interface Props {
  pairedRows: PairedRow[]
  /** Ends in the loaded window that close no duty — only for the bulk-delete warning. */
  unpairedEnds?: { id: string; sa_id: string; submitted_at: string }[]
  dayRows: SoundoffEntry[]
  saOptions: { id: string; full_name: string | null }[]
  /** The SAs the stat tiles count (Day-off Overdue). `saOptions` is the filter
   *  dropdown and may carry one extra, linked (?sa_id=) SA who is not on duty;
   *  that SA must never move a tile. Defaults to `saOptions`. */
  statSaOptions?: { id: string; full_name: string | null }[]
  /** SA to pre-select in the filter (server-validated ?sa_id=). Seeds state only. */
  initialSaId?: string
  missingSAs: { id: string; full_name: string | null; area: string | null }[]
  /** When true, the current user is an admin — can delete any row. */
  isAdmin?: boolean
  /** The current user's auth id — used to determine if a row is owner-deletable. */
  currentUserId?: string
  // Server-computed — never derive `today`/`nowMs` from the device clock here,
  // or the server HTML and the device clock can disagree and fail hydration.
  today: string
  nowMs: number
}

function StatCard({ label, value, color }: { label: string; value: string | number; color: string }) {
  return (
    <div className={`rounded-xl border p-4 ${color}`}>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-xs font-medium mt-0.5 opacity-80">{label}</p>
    </div>
  )
}

function WarnBadge({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-1 text-amber-600 text-xs font-medium mt-1 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5 w-fit">
      <svg className="w-3 h-3 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M12 3a9 9 0 100 18A9 9 0 0012 3z" />
      </svg>
      {text}
    </div>
  )
}

/** A duty that looks split from the one before it: a quick restart after an End
 *  (restartGapMinutes), or a Start with the previous duty still open. Admins get
 *  a link to the Start's page, which offers "Merge with previous duty". */
function SplitDutyNotice({ row, canMerge }: { row: PairedRow; canMerge: boolean }) {
  const gap = row.restartGapMinutes ?? null
  if (!row.start || (gap === null && !row.missingPriorEnd)) return null
  return (
    <>
      {gap !== null && (
        <WarnBadge text={`Started again ${gap <= 1 ? 'a minute' : `${gap} minutes`} after the previous End of Duty`} />
      )}
      {canMerge && (
        <Link
          href={`/dashboard/reports/securityassistant/soundoff/${row.start.id}`}
          className={`mt-1 inline-flex items-center text-xs font-medium text-amber-800 underline hover:text-amber-950 ${TAP_LG}`}
        >
          Review &amp; merge with previous duty →
        </Link>
      )}
    </>
  )
}

/** Bulk-delete confirm text: the Trash line, plus what the delete does to duties
 *  whose Start or End is selected without its partner. */
function BulkDeleteDescription({ ids, rows, unpairedEnds }: {
  ids: string[]; rows: PairedRow[]; unpairedEnds: { id: string; sa_id: string; submitted_at: string }[]
}) {
  // The page's Starts and their Ends, as one timeline per SA (an End sits on one row only).
  const entries = rows.flatMap((r) => [
    ...(r.start ? [{ id: r.start.id, type: 'start', submitted_at: r.start.submitted_at, sa_id: r.start.sa_id }] : []),
    ...(r.end ? [{ id: r.end.id, type: 'end', submitted_at: r.end.submitted_at, sa_id: r.end.sa_id }] : []),
  ]).concat(unpairedEnds.map((e) => ({ ...e, type: 'end' })))
  const { reopened, joined, detached } = bulkDeleteWarnings(new Set(ids), entries)
  return (
    <>
      They move to Trash — a super-admin can restore them.
      {reopened > 0 && (
        <span className="mt-2 block font-medium text-amber-800">
          {reopened === 1 ? '1 duty' : `${reopened} duties`} will be left with no End of Duty (shown as “No end submitted”).
        </span>
      )}
      {joined > 0 && (
        <span className="mt-2 block font-medium text-amber-800">
          {joined === 1 ? '1 duty' : `${joined} duties`} will then end at a different End of Duty.
        </span>
      )}
      {detached > 0 && (
        <span className="mt-2 block font-medium text-amber-800">
          {detached === 1 ? '1 End of Duty' : `${detached} Ends of Duty`} will no longer close any duty.
        </span>
      )}
    </>
  )
}

// Bulk-select checkbox whose wrapping <label> is the real 44px target — the
// CheckRow idiom (sr-only input + custom box span) scaled down for a compact
// row-selection tag rather than a full-width settings row. `-m-1 p-1` is the
// hit-slop idiom: the padding grows the tap area without visually growing the
// 16px box, so it drops cleanly into the tight header rows it's used in.
function SelectCheckbox({ checked, label, ariaLabel, onToggle }: {
  checked: boolean
  label?: string
  ariaLabel: string
  onToggle: (e: React.MouseEvent) => void
}) {
  return (
    <label
      className={`flex items-center gap-1 -m-1 p-1 cursor-pointer select-none text-gray-400 ${TAP_LG}`}
      onClick={(e) => e.stopPropagation()}
    >
      <input
        type="checkbox"
        aria-label={ariaLabel}
        checked={checked}
        onClick={(e) => { e.stopPropagation(); onToggle(e) }}
        onChange={() => { /* handled in onClick */ }}
        className="sr-only"
      />
      <span className={`h-4 w-4 rounded border flex items-center justify-center transition-colors flex-shrink-0 ${
        checked ? 'bg-blue-600 border-blue-600' : 'border-gray-300 bg-white'
      }`}>
        {checked && (
          <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        )}
      </span>
      {label && <span className="text-xs uppercase tracking-wider">{label}</span>}
    </label>
  )
}

// Selection for one half of a duty row (start OR end sound-off) — rendered in
// the cell it deletes, next to that sound-off's name, so it's obvious which
// record a tick refers to.
type CellSelect = { checked: boolean; onToggle: (e: React.MouseEvent) => void }

function CellSelectCheckbox({ select, ariaLabel, title }: { select: CellSelect; ariaLabel: string; title: string }) {
  return (
    // `min-width`/`min-height` DO apply to a replaced element, so a TAP_* family
    // on a bare native checkbox sizes the GLYPH — a 16x44 box, not a hit area
    // (#1035) — and a replaced element paints no `::before`, so it cannot take a
    // slop either. The only shape that works is label-as-target, and it is
    // already in this file: the `lg:hidden` DutyCard renders `SelectCheckbox`,
    // whose wrapping <label> carries TAP_LG. That card is what a phone gets.
    // tap-ok: a bare native checkbox, in the `hidden lg:block` desktop table
    // only — the `lg:hidden` DutyCard's label-wrapped checkbox is the 44px
    // target a thumb lands on.
    <input
      type="checkbox"
      aria-label={ariaLabel}
      title={title}
      checked={select.checked}
      onClick={(e) => { e.stopPropagation(); select.onToggle(e) }}
      onChange={() => { /* handled in onClick */ }}
      className="mt-0.5 h-4 w-4 flex-shrink-0 rounded border-gray-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
    />
  )
}

function StartCell({ entry, missingPriorEnd, select, splitNotice }: { entry: SoundoffEntry | null; missingPriorEnd: boolean; select?: CellSelect; splitNotice?: React.ReactNode }) {
  if (!entry) {
    return (
      <td className="px-4 py-3 border-b border-gray-100 align-top">
        <WarnBadge text="No start submitted" />
      </td>
    )
  }
  const nameArea = [entry.sa?.full_name, entry.sa?.area].filter(Boolean).join(' — ')
  const risk = computeTamperRisk({
    latitude: entry.latitude,
    longitude: entry.longitude,
    photoUrl: entry.photo_url,
    isOnDuty: entry.status !== 'day_off',
  })
  const name = entry.sa?.full_name ?? ''
  return (
    <td className={`px-4 py-3 border-b border-gray-100 align-top transition-colors ${select?.checked ? 'bg-blue-50' : ''}`}>
      <div className="flex items-start gap-3">
        {select && (
          <CellSelectCheckbox
            select={select}
            ariaLabel={`Select start-of-duty sound-off${name ? ` for ${name}` : ''}`}
            title="Select this start-of-duty sound-off"
          />
        )}
        <div className="min-w-0 flex-1">
          {/* `TAP_LG` is INERT: StartCell renders only inside the `hidden lg:block`
              desktop table, so below `lg` there is no box to size and from `lg` up
              it reverts. Constant rather than a desktop-only opt-out marker — that claim
              has shipped FALSE twice (#1004, #1009); see RankedSection.tsx's
              SortHeader. If this cell is ever rendered below `lg`, it is 44px that
              day, and the `block` it already carries is what makes it bind. */}
          <Link href={`/dashboard/reports/securityassistant/soundoff/${entry.id}`} className={`group block ${TAP_LG}`}>
            <div className="text-gray-900 text-sm font-medium group-hover:text-blue-700 truncate">{nameArea || '—'}</div>
            <div className="text-gray-400 text-xs mt-0.5"><PhtDateTime value={entry.submitted_at} preset="long" /></div>
          </Link>
          {missingPriorEnd && <WarnBadge text="Started without submitting prior end of duty" />}
          {splitNotice}
          {entry.status !== 'day_off' && (
            <div className="mt-1"><TamperRiskBadge risk={risk} verifiedFallback /></div>
          )}
        </div>
      </div>
    </td>
  )
}

function EndCell({ entry, select }: { entry: SoundoffEntry | null; select?: CellSelect }) {
  if (!entry) {
    return (
      <td className="px-4 py-3 border-b border-gray-100 align-top border-l border-gray-200">
        <WarnBadge text="No end submitted" />
      </td>
    )
  }
  const nameArea = [entry.sa?.full_name, entry.sa?.area].filter(Boolean).join(' — ')
  const risk = computeTamperRisk({
    latitude: entry.latitude,
    longitude: entry.longitude,
    photoUrl: entry.photo_url,
    isOnDuty: entry.status !== 'day_off',
  })
  const name = entry.sa?.full_name ?? ''
  return (
    <td className={`px-4 py-3 border-b border-gray-100 align-top border-l border-gray-200 transition-colors ${select?.checked ? 'bg-blue-50' : ''}`}>
      <div className="flex items-start gap-3">
        {select && (
          <CellSelectCheckbox
            select={select}
            ariaLabel={`Select end-of-duty sound-off${name ? ` for ${name}` : ''}`}
            title="Select this end-of-duty sound-off"
          />
        )}
        <div className="min-w-0 flex-1">
          {/* `TAP_LG` is INERT, exactly as in StartCell above. */}
          <Link href={`/dashboard/reports/securityassistant/soundoff/${entry.id}`} className={`group block ${TAP_LG}`}>
            <div className="text-gray-900 text-sm font-medium group-hover:text-blue-700 truncate">{nameArea || '—'}</div>
            <div className="text-gray-400 text-xs mt-0.5"><PhtDateTime value={entry.submitted_at} preset="long" /></div>
          </Link>
          {entry.status !== 'day_off' && (
            <div className="mt-1"><TamperRiskBadge risk={risk} verifiedFallback /></div>
          )}
        </div>
      </div>
    </td>
  )
}

const SCORE_TEXT: Record<ScoreBand, string> = {
  none: 'text-gray-400',
  green: 'text-green-700',
  amber: 'text-amber-600',
  red: 'text-red-600',
}

// Colour-banded inspection-score chip: a star + the one-decimal average
// (≥4 green, ≥3 amber, <3 red — matching the inspection detail page). Renders
// a muted ★— when there's no scored report (value null).
function ScoreChip({ value, className = '' }: { value: number | null; className?: string }) {
  return (
    <span
      className={`inline-flex items-center gap-0.5 font-semibold tabular-nums ${SCORE_TEXT[scoreBand(value)]} ${className}`}
      title={value == null ? 'No inspection score yet' : `Average inspection score ${value.toFixed(1)} of 5`}
    >
      <svg className="w-3 h-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
        <path d="M9.05 2.93c.3-.92 1.6-.92 1.9 0l1.37 4.2a1 1 0 00.95.7h4.41c.97 0 1.37 1.24.59 1.81l-3.57 2.6a1 1 0 00-.36 1.11l1.36 4.2c.3.93-.76 1.7-1.54 1.12l-3.57-2.59a1 1 0 00-1.17 0l-3.57 2.59c-.78.58-1.84-.19-1.54-1.11l1.36-4.2a1 1 0 00-.36-1.12l-3.57-2.6c-.78-.56-.38-1.8.59-1.8h4.41a1 1 0 00.95-.7l1.37-4.2z" />
      </svg>
      {value == null ? '—' : value.toFixed(1)}
    </span>
  )
}

// "Visited after this duty ended" for one report, "N visited after this duty ended" for several.
function visitedAfterEndText(n: number): string {
  return n === 1 ? 'Visited after this duty ended' : `${n} visited after this duty ended`
}

// Inspection breakdown, shared by the mobile card and the desktop table cell.
// The green pill is a toggle (its expanded state is owned by the parent so the
// header's expand-all/collapse-all can drive every row); it also shows the
// duty-level average score. Expanding reveals each store with its own per-store
// average-score chip, linking straight to its report (or a store-scoped list
// when it has several), plus "View all" link(s): one for a single-client duty,
// one per client (McDonald's / Planet Sports) for a duty that covered both.
// A dated report whose visit started after the End of the duty it sits under gets a small amber hint (the line under the pill, and on
// its store when expanded); placement and counts are unchanged.
// `unit` keeps each surface's wording ('report' on desktop, 'inspection' on
// mobile). `avgScore` is the duty-level mean of all reports.
function InspectionBreakdown({
  count, byStore, win, unit, avgScore, expanded, onToggle,
}: {
  count: number
  byStore: InspectionStoreBucket[]
  win: { saId: string; fromIso: string; toIso: string | null }
  unit: 'report' | 'inspection'
  avgScore: number | null
  expanded: boolean
  onToggle: () => void
}) {
  if (count === 0) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-1 bg-red-50 text-red-600 text-xs font-semibold rounded-full border border-red-200">
        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
        {unit === 'inspection' ? 'No inspections' : 'None'}
      </span>
    )
  }

  const label = `${count} ${count === 1 ? unit : `${unit}s`}`
  const afterEndTotal = byStore.reduce((n, b) => n + b.visitedAfterEnd, 0)
  // One list link per client present. A single-client duty gets "View all N"
  // whenever there's more than one report (so the breakdown is never a dead end
  // — e.g. several reports filed with no store). A mixed McDo + Planet Sports
  // duty has no single combined list, so each client gets its own line.
  const clientLinks = perClientInspectionHrefs(byStore, win)
  const viewAllLinks =
    clientLinks.length > 1
      ? clientLinks.map((c) => ({
          key: c.client,
          href: c.href,
          text: `View ${c.count} ${INSPECTION_CLIENT_LABEL[c.client]} ${c.count === 1 ? unit : `${unit}s`} →`,
        }))
      : clientLinks.length === 1 && count > 1
        ? [{ key: clientLinks[0].client, href: clientLinks[0].href, text: `View all ${label} →` }]
        : []

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={`${expanded ? 'Hide' : 'Show'} inspected stores (${label}${avgScore != null ? `, average score ${avgScore.toFixed(1)} of 5` : ''})`}
        className={`inline-flex items-center gap-1 px-2 py-1 bg-green-50 text-green-700 text-xs font-semibold rounded-full border border-green-200 hover:bg-green-100 transition-colors ${TAP_LG}`}
      >
        <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
          <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
        </svg>
        {label}
        {avgScore != null && (
          <>
            <span className="text-green-400" aria-hidden="true">·</span>
            <ScoreChip value={avgScore} />
          </>
        )}
        <svg
          className={`w-3 h-3 transition-transform ${expanded ? 'rotate-180' : ''}`}
          fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {afterEndTotal > 0 && (
        <p className="block w-fit rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900">
          {visitedAfterEndText(afterEndTotal)}
        </p>
      )}

      {expanded && (
        <ul className="text-[11px] text-gray-600 space-y-0.5 max-w-[260px]">
          {byStore.map((s) => {
            const href = storeInspectionHref(s, win)
            const text = s.count > 1 ? `${s.name} (${s.count})` : s.name
            return (
              <li key={`${s.storeId ?? 'unassigned'}-${s.client ?? ''}`}>
                {href ? (
                  <Link
                    href={href}
                    className={`group flex items-center justify-between gap-2 hover:text-blue-700 transition-colors ${TAP_LG}`}
                  >
                    <span className="truncate" title={s.name}>{text}</span>
                    <span className="flex items-center gap-1.5 flex-shrink-0">
                      <ScoreChip value={s.avgScore} />
                      <span className="text-blue-500 group-hover:translate-x-0.5 transition-transform">→</span>
                    </span>
                  </Link>
                ) : (
                  <div className="flex items-center justify-between gap-2 text-gray-400">
                    <span className="truncate" title={s.name}>{text}</span>
                    <ScoreChip value={s.avgScore} className="flex-shrink-0" />
                  </div>
                )}
                {/* With one store the line would only repeat the pill hint above. */}
                {byStore.length > 1 && s.visitedAfterEnd > 0 && (
                  <p className="text-[11px] text-amber-800">{visitedAfterEndText(s.visitedAfterEnd)}</p>
                )}
              </li>
            )
          })}
          {viewAllLinks.map((v, i) => (
            <li key={v.key} className={i === 0 ? 'pt-0.5' : undefined}>
              <Link href={v.href} className={`inline-flex items-center text-blue-600 hover:underline font-medium ${TAP_LG}`}>
                {v.text}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function InspectionCell({
  start, count, byStore, nextStartTime, avgScore, expanded, onToggle,
}: {
  start: SoundoffEntry | null
  count: number
  byStore: InspectionStoreBucket[]
  nextStartTime: string | null
  avgScore: number | null
  expanded: boolean
  onToggle: () => void
}) {
  if (!start) {
    return <td className="px-4 py-3 border-b border-gray-100 border-l border-gray-200 align-top" />
  }
  return (
    <td className="px-4 py-3 border-b border-gray-100 border-l border-gray-200 align-top">
      <InspectionBreakdown
        count={count}
        byStore={byStore}
        win={{ saId: start.sa_id, fromIso: start.submitted_at, toIso: nextStartTime }}
        unit="report"
        avgScore={avgScore}
        expanded={expanded}
        onToggle={onToggle}
      />
    </td>
  )
}

function DutyCard({ row, index, expanded, onToggle, startSelectable, endSelectable, startChecked, endChecked, onToggleStart, onToggleEnd, canMerge = false }: {
  row: PairedRow; index: number; expanded: boolean; onToggle: () => void
  canMerge?: boolean
  startSelectable?: boolean; endSelectable?: boolean
  startChecked?: boolean; endChecked?: boolean
  onToggleStart?: (e: React.MouseEvent) => void; onToggleEnd?: (e: React.MouseEvent) => void
}) {
  const start = row.start
  const end = row.end
  const startNameArea = start ? [start.sa?.full_name, start.sa?.area].filter(Boolean).join(' — ') : ''
  const startRisk = start ? computeTamperRisk({
    latitude: start.latitude,
    longitude: start.longitude,
    photoUrl: start.photo_url,
    isOnDuty: start.status !== 'day_off',
  }) : null
  const endRisk = end ? computeTamperRisk({
    latitude: end.latitude,
    longitude: end.longitude,
    photoUrl: end.photo_url,
    isOnDuty: end.status !== 'day_off',
  }) : null
  const isHighlighted = startChecked || endChecked
  return (
    <div className={`bg-white rounded-xl border shadow-sm p-4 space-y-3 ${isHighlighted ? 'border-blue-300 bg-blue-50/30' : 'border-blue-100'}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-xs text-gray-400 font-medium">{index}.</p>
          <p className="text-sm font-semibold text-gray-900 truncate">{startNameArea || '—'}</p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {start && (
            <Link
              href={`/dashboard/reports/securityassistant/soundoff/${start.id}`}
              className={`inline-flex items-center text-xs text-blue-600 hover:underline ${TAP_LG}`}
            >
              View →
            </Link>
          )}
        </div>
      </div>
      {(start || end) && (
        <div className="flex flex-wrap gap-2">
          {start && start.status !== 'day_off' && (
            <TamperRiskBadge risk={startRisk} verifiedFallback />
          )}
          {end && end.status !== 'day_off' && (
            <TamperRiskBadge risk={endRisk} verifiedFallback />
          )}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 text-xs">
        <div className={`rounded-lg -m-1.5 p-1.5 transition-colors ${startChecked ? 'bg-blue-100/60' : ''}`}>
          {startSelectable ? (
            <SelectCheckbox
              checked={!!startChecked}
              label="Start"
              ariaLabel={`Select start-of-duty sound-off${start?.sa?.full_name ? ` for ${start.sa.full_name}` : ''}`}
              onToggle={(e) => onToggleStart?.(e)}
            />
          ) : (
            <p className="text-gray-400 uppercase tracking-wider mb-0.5">Start</p>
          )}
          {start ? (
            <p className="text-gray-700"><PhtDateTime value={start.submitted_at} preset="long" /></p>
          ) : (
            <span className="text-amber-600 font-medium">No start submitted</span>
          )}
        </div>
        <div className={`rounded-lg -m-1.5 p-1.5 transition-colors ${endChecked ? 'bg-blue-100/60' : ''}`}>
          {endSelectable ? (
            <SelectCheckbox
              checked={!!endChecked}
              label="End"
              ariaLabel={`Select end-of-duty sound-off${end?.sa?.full_name ? ` for ${end.sa.full_name}` : ''}`}
              onToggle={(e) => onToggleEnd?.(e)}
            />
          ) : (
            <p className="text-gray-400 uppercase tracking-wider mb-0.5">End</p>
          )}
          {end ? (
            <p className="text-gray-700"><PhtDateTime value={end.submitted_at} preset="long" /></p>
          ) : (
            <span className="text-amber-600 font-medium">No end submitted</span>
          )}
        </div>
      </div>

      {row.missingPriorEnd && (
        <WarnBadge text="Started without submitting prior end of duty" />
      )}
      <SplitDutyNotice row={row} canMerge={canMerge} />

      {start && (
        <InspectionBreakdown
          count={row.inspectionCount}
          byStore={row.inspectionsByStore}
          win={{ saId: start.sa_id, fromIso: start.submitted_at, toIso: row.nextStartTime }}
          unit="inspection"
          avgScore={row.inspectionAvgScore}
          expanded={expanded}
          onToggle={onToggle}
        />
      )}
    </div>
  )
}

function exportCSV(rows: PairedRow[], dateFrom: string, dateTo: string) {
  const headers = ['SA Name', 'Area', 'Shift', 'Start Time', 'End Time', 'Inspections', 'Avg Score']
  const lines = rows.map(r => [
    escapeCsvCell(r.start?.sa?.full_name ?? ''),
    escapeCsvCell(r.start?.sa?.area ?? ''),
    escapeCsvCell(r.start?.shift ?? ''),
    escapeCsvCell(r.start ? formatPhtDateTime(r.start.submitted_at, 'long') : ''),
    escapeCsvCell(r.end ? formatPhtDateTime(r.end.submitted_at, 'long') : ''),
    escapeCsvCell(String(r.inspectionCount)),
    escapeCsvCell(r.inspectionAvgScore == null ? '' : r.inspectionAvgScore.toFixed(1)),
  ].join(','))
  const csv = [headers.map(escapeCsvCell).join(','), ...lines].join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const suffix = dateFrom && dateTo
    ? `${dateFrom}_to_${dateTo}`
    : dateFrom ? `from_${dateFrom}`
    : dateTo ? `until_${dateTo}`
    : todayPHT()
  download(blob, `soundoff_${suffix}.csv`)
}

export default function SoundoffDashboard({ pairedRows, unpairedEnds = [], dayRows, saOptions, statSaOptions, initialSaId, missingSAs, isAdmin = false, currentUserId, today, nowMs }: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [isBulk, startBulk] = useTransition()
  // Bulk-delete dialog: ids are captured at click time (the count in the title is
  // the array sent to the action) and kept in their own state, with `open` driven
  // separately so the copy does not blank during the close animation.
  const [bulkIds, setBulkIds] = useState<string[]>([])
  const [bulkOpen, setBulkOpen] = useState(false)
  // A refused bulk Trash (for example a sound-off inside a submitted payroll period) is shown inline, not as a toast that vanishes.
  const [bulkError, setBulkError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [saFilter, setSaFilter] = useState(initialSaId ?? '')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [dutyPage, setDutyPage] = useState(0)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  // Which duties' inspection breakdowns are expanded (keyed by start id). Lifted
  // here so the header expand-all/collapse-all can drive every visible row and
  // mobile + desktop stay in sync for the same duty.
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set())

  const toggleRow = useCallback((key: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const isFiltered = !!(search || saFilter || dateFrom || dateTo)

  // `today`/`nowMs` come from the server (see Props) — never recompute them
  // from the device clock here, or the server HTML and the device clock can
  // disagree and fail hydration.
  const todayStart = useMemo(() => new Date(phtDayBoundsUtc(today).gteUtc), [today])
  const cutoff14h = useMemo(() => new Date(nowMs - 14 * 60 * 60 * 1000), [nowMs])
  const sevenDaysAgo = useMemo(() => new Date(nowMs - 7 * 24 * 60 * 60 * 1000), [nowMs])

  // Most recent paired row per SA (pairedRows sorted newest first)
  const latestBySa = useMemo(() => {
    const map = new Map<string, PairedRow>()
    for (const r of pairedRows) {
      if (!r.start) continue
      if (!map.has(r.start.sa_id)) map.set(r.start.sa_id, r)
    }
    return map
  }, [pairedRows])

  const todayCount = useMemo(() =>
    pairedRows.filter(r => r.start && new Date(r.start.submitted_at) >= todayStart).length,
    [pairedRows, todayStart]
  )

  const onDutyCount = useMemo(() =>
    [...latestBySa.values()].filter(r => r.end === null).length,
    [latestBySa]
  )

  const missingEndCount = useMemo(() =>
    [...latestBySa.values()].filter(r =>
      r.end === null && r.start && new Date(r.start.submitted_at) < cutoff14h
    ).length,
    [latestBySa, cutoff14h]
  )

  const dayoffOverdueCount = useMemo(() => {
    const saIdsWithRecentDayOff = new Set(
      dayRows.filter(r => new Date(r.submitted_at) >= sevenDaysAgo).map(r => r.sa_id)
    )
    return (statSaOptions ?? saOptions).filter(sa => !saIdsWithRecentDayOff.has(sa.id)).length
  }, [dayRows, saOptions, statSaOptions, sevenDaysAgo])

  // Filtered duty rows
  const filteredPaired = useMemo(() => {
    let rows = pairedRows
    if (search) {
      const q = search.toLowerCase()
      rows = rows.filter(r =>
        r.start?.sa?.full_name?.toLowerCase().includes(q) ||
        r.start?.sa?.area?.toLowerCase().includes(q)
      )
    }
    if (saFilter) rows = rows.filter(r => r.start?.sa_id === saFilter)
    if (dateFrom) rows = rows.filter(r => r.start && r.start.submitted_at >= phtDayBoundsUtc(dateFrom).gteUtc)
    if (dateTo) {
      const toEnd = phtDayBoundsUtc(dateTo).lteUtc
      rows = rows.filter(r => r.start && r.start.submitted_at <= toEnd)
    }
    return rows
  }, [pairedRows, search, saFilter, dateFrom, dateTo])

  // Filtered day-off rows
  const filteredDay = useMemo(() => {
    let rows = dayRows
    if (search) {
      const q = search.toLowerCase()
      rows = rows.filter(r =>
        r.sa?.full_name?.toLowerCase().includes(q) ||
        r.sa?.area?.toLowerCase().includes(q)
      )
    }
    if (saFilter) rows = rows.filter(r => r.sa_id === saFilter)
    return rows
  }, [dayRows, search, saFilter])

  const totalDutyPages = Math.max(1, Math.ceil(filteredPaired.length / pageSize))
  const safeDutyPage = Math.min(dutyPage, totalDutyPages - 1)
  const dutySlice = filteredPaired.slice(safeDutyPage * pageSize, (safeDutyPage + 1) * pageSize)
  const offset = safeDutyPage * pageSize

  // Expand-all/collapse-all acts on the visible page only (the list paginates),
  // and only on rows that actually have a breakdown to expand.
  const eligibleKeys = useMemo(
    () => dutySlice.filter((r) => r.start && r.inspectionCount > 0).map((r) => r.start!.id),
    [dutySlice]
  )
  const allExpanded = eligibleKeys.length > 0 && eligibleKeys.every((k) => expandedRows.has(k))

  const toggleAll = useCallback(() => {
    setExpandedRows((prev) => {
      const next = new Set(prev)
      if (eligibleKeys.every((k) => next.has(k))) {
        for (const k of eligibleKeys) next.delete(k)
      } else {
        for (const k of eligibleKeys) next.add(k)
      }
      return next
    })
  }, [eligibleKeys])

  // Row-selection: only rows the current user can delete (admin OR owner).
  // Collects all individual sa_soundoff ids visible in the dashboard:
  // — start entries from paired rows (always present, drives the pair key)
  // — end entries from paired rows (may be null if SA hasn't ended duty yet)
  // — day-off rows (separate section)
  const isDeletable = useCallback((entry: SoundoffEntry) => {
    return isAdmin || entry.submitted_by === currentUserId
  }, [isAdmin, currentUserId])

  const deletableIds = useMemo(() => {
    const ids: string[] = []
    for (const row of filteredPaired) {
      if (row.start && isDeletable(row.start)) ids.push(row.start.id)
      if (row.end && isDeletable(row.end)) ids.push(row.end.id)
    }
    for (const row of filteredDay) {
      if (isDeletable(row)) ids.push(row.id)
    }
    return ids
  }, [filteredPaired, filteredDay, isDeletable])

  const hasAnyDeletable = deletableIds.length > 0
  const sel = useRowSelection(deletableIds)

  function handleBulkDelete() {
    const ids = Array.from(sel.selected)
    if (ids.length === 0) return
    setBulkError(null)
    setBulkIds(ids)
    setBulkOpen(true)
  }

  function runBulkDelete() {
    const ids = bulkIds
    startBulk(async () => {
      try {
        const res = await softDeleteSoundoffs(ids)
        // The server answered: a returned error revalidates nothing, so a refresh owed from an earlier rejection runs now.
        const owed = noteServerReached()
        if (!res.ok) { if (owed) void safeRefresh(); setBulkError(res.error); toast.error(res.error); return }
        sel.clear()
        const extra = res.skipped ? ` (${res.skipped} skipped — not yours)` : ''
        if (res.count === 0) {
          // Nothing was trashed (every row was someone else's, or already gone).
          // softDeleteOwned returns early without revalidating here, so refresh
          // to drop any rows that were already gone.
          toast.info(`Nothing moved to Trash${extra}`)
          await safeRefresh({ startTransition: startBulk })
          return
        }
        // softDeleteOwned revalidates this page, so the success path needs no router.refresh() (the rejection path below does).
        toast.success(`${res.count} moved to Trash${extra}.`, {
          duration: 6000,
          action: { label: 'View Trash', onClick: () => router.push('/dashboard/admin/reports-trash?tab=soundoff') },
        })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'sa-soundoff:bulk-delete')
        // The call rejected, so some or all rows may already be in Trash: refresh once so the list shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setBulkOpen(false)
      }
    })
  }

  function clearFilters() {
    setSearch('')
    setSaFilter('')
    setDateFrom('')
    setDateTo('')
    setDutyPage(0)
  }

  return (
    <PullToRefresh onRefresh={async () => { await safeRefresh() }}>
    <div className="space-y-5">
      <SoundoffNewItemsBanner />

      {/* Stat Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard
          label="Today's Sound-offs"
          value={todayCount}
          color="bg-blue-50 border-blue-200 text-blue-900"
        />
        <StatCard
          label="SAs On Duty"
          value={onDutyCount}
          color="bg-green-50 border-green-200 text-green-900"
        />
        <StatCard
          label="Missing End of Duty"
          value={missingEndCount}
          color={missingEndCount > 0 ? 'bg-red-50 border-red-200 text-red-900' : 'bg-gray-50 border-gray-200 text-gray-800'}
        />
        <StatCard
          label="Day-off Overdue"
          value={dayoffOverdueCount}
          color={dayoffOverdueCount > 0 ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-gray-50 border-gray-200 text-gray-800'}
        />
      </div>

      {/* Missing Today's Sound-off */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-sm">
        <div style={{ backgroundColor: '#0F172A' }} className="px-5 py-3">
          <span className="text-xs font-bold text-white uppercase tracking-widest">
            No Sound-off in Last 24 Hours
          </span>
        </div>
        {missingSAs.length === 0 ? (
          <div className="bg-green-50 px-5 py-3 flex items-center gap-2">
            <svg className="w-4 h-4 text-green-600 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
              <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
            </svg>
            <span className="text-sm font-medium text-green-700">All SAs have sounded off in the last 24 hours</span>
          </div>
        ) : (
          <div className="divide-y divide-red-100">
            {missingSAs.map(sa => (
              <div key={sa.id} className="px-5 py-2.5 bg-red-50 flex items-center justify-between">
                <span className="text-sm font-medium text-red-800">{sa.full_name ?? '—'}</span>
                {sa.area && <span className="text-xs text-red-400">{sa.area}</span>}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Filter Bar */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3 shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-48">
            <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11A6 6 0 1 1 5 11a6 6 0 0 1 12 0z" />
            </svg>
            <input
              type="search"
              enterKeyHint="search"
              value={search}
              onChange={e => { setSearch(e.target.value); setDutyPage(0) }}
              placeholder="Search SA name or area…"
              className={`w-full border border-gray-300 text-base md:text-sm pl-9 pr-3 py-2 rounded-lg placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-400 focus:border-transparent ${TAP_LG}`}
            />
          </div>
          <SaFilterSelect
            value={saFilter}
            onChange={(v) => { setSaFilter(v); setDutyPage(0) }}
            options={saOptions.map((sa) => ({ id: sa.id, name: sa.full_name ?? sa.id }))}
            placeholder="All SAs"
            ariaLabel="Filter by Security Assistant"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-gray-500 font-medium">Date range</span>
          <input
            type="date"
            value={dateFrom}
            onChange={e => { setDateFrom(e.target.value); setDutyPage(0) }}
            className={`text-base md:text-sm border border-gray-300 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_LG}`}
          />
          <span className="text-xs text-gray-400">to</span>
          <input
            type="date"
            value={dateTo}
            onChange={e => { setDateTo(e.target.value); setDutyPage(0) }}
            className={`text-base md:text-sm border border-gray-300 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_LG}`}
          />
          {isFiltered && (
            <button
              onClick={clearFilters}
              className={`text-xs text-gray-500 hover:text-gray-700 border border-gray-300 rounded-lg px-2.5 py-1.5 hover:bg-gray-50 transition-colors ${TAP_LG}`}
            >
              Clear all
            </button>
          )}
          <button
            onClick={() => exportCSV(filteredPaired, dateFrom, dateTo)}
            className={`ml-auto flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700 border border-blue-200 hover:border-blue-400 bg-blue-50 hover:bg-blue-100 rounded-lg px-3 py-1.5 transition-colors ${TAP_LG}`}
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
            Export CSV
            <span className="font-semibold">({filteredPaired.length})</span>
          </button>
        </div>
      </div>

      {/* Duty list — desktop table + mobile card layout */}
      <div>
        {/* Expand-all / collapse-all — drives every breakdown on the current page */}
        {eligibleKeys.length > 0 && (
          <div className="flex justify-end mb-2">
            <button
              type="button"
              onClick={toggleAll}
              title="Expands or collapses every inspection breakdown on this page"
              className={`inline-flex items-center gap-1.5 text-xs font-medium text-gray-600 hover:text-gray-900 border border-gray-300 rounded-lg px-2.5 py-1.5 hover:bg-gray-50 transition-colors ${TAP_LG}`}
            >
              <svg
                className={`w-3.5 h-3.5 transition-transform ${allExpanded ? 'rotate-180' : ''}`}
                fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
              {allExpanded ? 'Collapse all' : 'Expand all'}
            </button>
          </div>
        )}

        {/* Mobile: stacked cards */}
        <div className="lg:hidden space-y-2">
          {dutySlice.length > 0 ? (
            dutySlice.map((row, i) => {
              const key = row.start?.id
              const startSelectable = hasAnyDeletable && !!row.start && isDeletable(row.start)
              const endSelectable = hasAnyDeletable && !!row.end && isDeletable(row.end)
              return (
                <DutyCard
                  key={key ?? i}
                  row={row}
                  index={offset + i + 1}
                  expanded={key ? expandedRows.has(key) : false}
                  onToggle={() => key && toggleRow(key)}
                  startSelectable={startSelectable}
                  endSelectable={endSelectable}
                  startChecked={startSelectable ? sel.isSelected(row.start!.id) : false}
                  endChecked={endSelectable ? sel.isSelected(row.end!.id) : false}
                  onToggleStart={(e) => sel.toggle(row.start!.id, { shift: e.shiftKey })}
                  onToggleEnd={(e) => sel.toggle(row.end!.id, { shift: e.shiftKey })}
                  canMerge={isAdmin}
                />
              )
            })
          ) : (
            <div className="bg-white rounded-xl border border-blue-100 px-4 py-10 text-center text-gray-400 shadow-sm">
              No records found.
            </div>
          )}
        </div>

        {/* Desktop: full table */}
        <div className="hidden lg:block bg-white rounded-xl border border-blue-100 overflow-x-auto shadow-sm">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
                <th className="px-4 py-4 text-left text-xs font-bold uppercase tracking-widest w-10">#</th>
                <th className="px-4 py-4 text-left text-xs font-bold uppercase tracking-widest">Start of Duty</th>
                <th className="px-4 py-4 text-left text-xs font-bold uppercase tracking-widest border-l border-white/10">End of Duty</th>
                <th className="px-4 py-4 text-left text-xs font-bold uppercase tracking-widest border-l border-white/10 whitespace-nowrap">Inspection Reports</th>
              </tr>
            </thead>
            <tbody>
              {dutySlice.length > 0
                ? dutySlice.map((row, i) => {
                    const key = row.start?.id
                    const startSelectable = hasAnyDeletable && !!row.start && isDeletable(row.start)
                    const endSelectable = hasAnyDeletable && !!row.end && isDeletable(row.end)
                    const startChecked = startSelectable && sel.isSelected(row.start!.id)
                    const endChecked = endSelectable && sel.isSelected(row.end!.id)
                    const rowHighlighted = startChecked || endChecked
                    return (
                    <tr key={key ?? i} className={`hover:bg-gray-50/50 transition-colors ${rowHighlighted ? 'bg-blue-50/40' : ''}`}>
                      <td className="px-4 py-3 border-b border-gray-100 text-xs font-medium text-gray-400 text-right align-top w-10">
                        {offset + i + 1}.
                      </td>
                      <StartCell
                        entry={row.start}
                        missingPriorEnd={row.missingPriorEnd}
                        splitNotice={<SplitDutyNotice row={row} canMerge={isAdmin} />}
                        select={startSelectable ? { checked: startChecked, onToggle: (e) => sel.toggle(row.start!.id, { shift: e.shiftKey }) } : undefined}
                      />
                      <EndCell
                        entry={row.end}
                        select={endSelectable ? { checked: endChecked, onToggle: (e) => sel.toggle(row.end!.id, { shift: e.shiftKey }) } : undefined}
                      />
                      <InspectionCell
                        start={row.start}
                        count={row.inspectionCount}
                        byStore={row.inspectionsByStore}
                        nextStartTime={row.nextStartTime}
                        avgScore={row.inspectionAvgScore}
                        expanded={key ? expandedRows.has(key) : false}
                        onToggle={() => key && toggleRow(key)}
                      />
                    </tr>
                    )
                  })
                : (
                  <tr>
                    <td colSpan={4} className="px-4 py-10 text-center text-gray-400">No records found.</td>
                  </tr>
                )
              }
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border border-t-0 border-blue-100 rounded-b-xl bg-gray-50">
          <p className="text-xs text-gray-500">
            {filteredPaired.length === 0
              ? '0'
              : `${offset + 1}–${Math.min((safeDutyPage + 1) * pageSize, filteredPaired.length)}`}{' '}
            of {filteredPaired.length}
          </p>
          <div className="flex items-center gap-2 text-xs text-gray-500">
            <label>Rows per page</label>
            <select
              value={pageSize}
              onChange={(e) => { setPageSize(Number(e.target.value)); setDutyPage(0) }}
              className={`border border-gray-300 rounded-md px-2 text-base md:text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_SELECT_LG}`}
            >
              {PAGE_SIZE_OPTIONS.map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
            <button
              onClick={() => setDutyPage((p) => Math.max(0, p - 1))}
              disabled={safeDutyPage === 0}
              className={`inline-flex items-center px-2.5 py-1 border border-gray-300 rounded-md disabled:opacity-40 hover:bg-white transition-colors ${TAP_LG}`}
            >
              ‹ Prev
            </button>
            <span className="tabular-nums">
              Page {safeDutyPage + 1} of {totalDutyPages}
            </span>
            <button
              onClick={() => setDutyPage((p) => Math.min(totalDutyPages - 1, p + 1))}
              disabled={safeDutyPage >= totalDutyPages - 1}
              className={`inline-flex items-center px-2.5 py-1 border border-gray-300 rounded-md disabled:opacity-40 hover:bg-white transition-colors ${TAP_LG}`}
            >
              Next ›
            </button>
          </div>
        </div>
      </div>

      {/* Day-off list — desktop table + mobile cards */}
      <div className="bg-white rounded-xl border border-blue-100 overflow-hidden shadow-sm">
        <div style={{ backgroundColor: '#1D4ED8' }} className="px-5 py-3">
          <span className="text-sm font-bold text-white uppercase tracking-widest">Day-off</span>
        </div>

        {/* Mobile: stacked cards */}
        <div className="lg:hidden divide-y divide-gray-100">
          {filteredDay.length > 0 ? (
            filteredDay.map((r, i) => {
              const sub = new Date(r.submitted_at)
              const days = diffDaysPHT(phtDateOf(r.submitted_at), today)
              const rowBg = days >= 7 ? 'bg-red-50' : days >= 3 ? 'bg-amber-50' : ''
              const dayLabel = days === 0 ? 'Today' : days === 1 ? '1 day ago' : `${days} days ago`
              const rowSelectable = hasAnyDeletable && isDeletable(r)
              const rowChecked = rowSelectable && sel.isSelected(r.id)
              return (
                <div key={r.id} className={`${rowBg} ${rowChecked ? 'ring-1 ring-inset ring-blue-300' : ''} px-4 py-3 flex items-start justify-between gap-3`}>
                  {rowSelectable && (
                    <div className="flex-shrink-0" onClick={(e) => e.stopPropagation()}>
                      <SelectCheckbox
                        checked={rowChecked}
                        ariaLabel={`Select day-off sound-off for ${r.sa?.full_name ?? ''}`}
                        onToggle={(e) => { e.stopPropagation(); sel.toggle(r.id, { shift: e.shiftKey }) }}
                      />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-gray-900 truncate">
                      <span className="text-gray-400 mr-2">{i + 1}.</span>
                      {r.sa?.full_name ?? '—'}
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      <PhtDateTime value={r.submitted_at} preset="long" /> ({sub.toLocaleDateString('en-PH', { weekday: 'long', timeZone: 'Asia/Manila' })})
                    </p>
                  </div>
                  <span className={`text-xs whitespace-nowrap font-semibold flex-shrink-0 ${
                    days >= 7 ? 'text-red-600' : days >= 3 ? 'text-amber-600' : 'text-gray-400'
                  }`}>
                    {dayLabel}
                  </span>
                </div>
              )
            })
          ) : (
            <p className="px-4 py-8 text-center text-gray-400 text-sm">No Day-off records.</p>
          )}
        </div>

        {/* Desktop: table */}
        <table className="hidden lg:table w-full text-sm border-collapse">
          <thead>
            <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
              {hasAnyDeletable && <th className="px-3 py-3 w-8" />}
              <th className="px-3 py-3 text-left text-xs font-bold uppercase tracking-widest w-8">#</th>
              <th className="px-3 py-3 text-left text-xs font-bold uppercase tracking-widest">SA Name</th>
              <th className="px-3 py-3 text-left text-xs font-bold uppercase tracking-widest whitespace-nowrap">Last Day-off</th>
              <th className="px-3 py-3 text-left text-xs font-bold uppercase tracking-widest whitespace-nowrap">Day</th>
              <th className="px-3 py-3 text-left text-xs font-bold uppercase tracking-widest whitespace-nowrap">Days Since</th>
            </tr>
          </thead>
          <tbody>
            {filteredDay.length > 0
              ? filteredDay.map((r, i) => {
                  const sub = new Date(r.submitted_at)
                  const days = diffDaysPHT(phtDateOf(r.submitted_at), today)
                  const rowBg = days >= 7 ? 'bg-red-50' : days >= 3 ? 'bg-amber-50' : ''
                  const rowSelectable = hasAnyDeletable && isDeletable(r)
                  const rowChecked = rowSelectable && sel.isSelected(r.id)
                  return (
                    <tr key={r.id} className={`${rowBg} ${rowChecked ? 'bg-blue-50/40' : ''} hover:opacity-80 transition-colors`}>
                      {hasAnyDeletable && (
                        <td className="px-3 py-2.5 border-b border-gray-100" onClick={(e) => e.stopPropagation()}>
                          {rowSelectable ? (
                            // Same structural reason as the duty table's two above: a replaced
                            // element takes the min-height on its own GLYPH and paints no
                            // `::before` for a slop, so label-as-target is the only shape that
                            // works — and the `lg:hidden` stacked row above already renders
                            // `SelectCheckbox` for the phone.
                            // tap-ok: a bare native checkbox, in the `hidden lg:table` desktop
                            // table only — the `lg:hidden` row above carries the 44px
                            // label-wrapped target.
                            <input
                              type="checkbox"
                              aria-label={`Select day-off sound-off for ${r.sa?.full_name ?? ''}`}
                              checked={rowChecked}
                              onClick={(e) => { e.stopPropagation(); sel.toggle(r.id, { shift: e.shiftKey }) }}
                              onChange={() => { /* handled in onClick */ }}
                              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                            />
                          ) : null}
                        </td>
                      )}
                      <td className="px-3 py-2.5 border-b border-gray-100 text-xs text-gray-400 text-right">{i + 1}.</td>
                      <td className="px-3 py-2.5 border-b border-gray-100 text-gray-900 text-sm font-medium whitespace-nowrap pr-6">
                        {r.sa?.full_name ?? '—'}
                      </td>
                      <td className="px-3 py-2.5 border-b border-gray-100 text-gray-500 text-xs whitespace-nowrap">
                        <PhtDateTime value={r.submitted_at} preset="long" />
                      </td>
                      <td className="px-3 py-2.5 border-b border-gray-100 text-gray-500 text-xs whitespace-nowrap">
                        {sub.toLocaleDateString('en-PH', { weekday: 'long', timeZone: 'Asia/Manila' })}
                      </td>
                      <td className="px-3 py-2.5 border-b border-gray-100 text-xs whitespace-nowrap">
                        <span className={
                          days >= 7 ? 'text-red-600 font-semibold'
                          : days >= 3 ? 'text-amber-600 font-semibold'
                          : 'text-gray-400'
                        }>
                          {days === 0 ? 'Today' : days === 1 ? '1 day ago' : `${days} days ago`}
                        </span>
                      </td>
                    </tr>
                  )
                })
              : (
                <tr>
                  <td colSpan={hasAnyDeletable ? 6 : 5} className="px-4 py-8 text-center text-gray-400">No Day-off records.</td>
                </tr>
              )
            }
          </tbody>
        </table>
      </div>

      {bulkError && (
        <div role="alert" className="flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          <span><strong>Not deleted.</strong> {bulkError}</span>
          <button type="button" onClick={() => setBulkError(null)} className={cn('shrink-0 text-red-700 underline', TAP_ALWAYS)}>Dismiss</button>
        </div>
      )}

      {/* Bulk Delete bar — floats above the bottom when rows are selected */}
      {hasAnyDeletable && sel.count > 0 && (() => {
        const actions: BulkBarAction[] = [
          {
            key: 'delete',
            label: 'Delete',
            tone: 'danger',
            onClick: handleBulkDelete,
            disabled: isBulk,
          },
        ]
        return (
          <BulkBar
            count={sel.count}
            actions={actions}
            onClear={sel.clear}
          />
        )
      })()}

      <ConfirmActionDialog
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        title={`Delete ${bulkIds.length} sound-off${bulkIds.length > 1 ? 's' : ''}?`}
        description={<BulkDeleteDescription ids={bulkIds} rows={pairedRows} unpairedEnds={unpairedEnds} />}
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isBulk}
        onConfirm={runBulkDelete}
      />
    </div>
    </PullToRefresh>
  )
}
