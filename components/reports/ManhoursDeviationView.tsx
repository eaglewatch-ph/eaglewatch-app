'use client'

import { compareBySaGroup, saGroupLabel } from '@/lib/deviations/sa-label'
import { useUrlParams } from '@/lib/use-url-params'
import { Fragment, useEffect, useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import PeriodFilterChips from '@/components/PeriodFilterChips'
import { PhtDate } from '@/components/datetime/PhtDate'
import { formatTime12, hoursBetween } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { DriftingStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { ResolveDriftRowButton } from '@/app/dashboard/admin/master-lists/stores/BulkResolveDrift'
import EditShiftTimesModal from '@/components/reports/EditShiftTimesModal'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { Panel } from '@/components/ui/panel'
import { TAP_MD, TAP_SELECT_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { hasAuthorization, pendingShiftNotice } from '@/lib/deviations/home-summary'
import type { ShiftGap } from '@/lib/deviations/shift-hours'


export type DetDevBlock = {
  id: string
  name: string
  dsAuthHrs: number
  dsActualHrs: number
  nsAuthHrs: number
  nsActualHrs: number
  // Signed authorised TEMPORARY hours — augmentation (tenant-paid, positive)
  // or temporary reduction (negative) — SEPARATE from dsAuthHrs/nsAuthHrs
  // (billed, permanent-only, never changes). Owner decision 2026-09-24:
  // deviation columns judge against dsAuthHrs+dsTempHrs (perm+temp), while
  // the Auth cell keeps showing dsAuthHrs/nsAuthHrs unchanged and annotates
  // the temp figure as a separate labelled line. Optional/undefined on pages
  // that haven't been upgraded — falls back to 0 (no temp adjustment).
  dsTempHrs?: number
  nsTempHrs?: number
  /** A day / night shift of a counted day has not finished, so it is not counted yet. */
  dsPending?: boolean
  nsPending?: boolean
  /** Authorized, but no duty at all is recorded for the period: listed apart, outside every total. Set for the
   *  supervisors portal only. */
  noHoursRecorded?: boolean
  /** Per-shift breakdown of the deviation (missing / short / extra hours); missing = zeros. */
  dsGap?: ShiftGap
  nsGap?: ShiftGap
  // SA grouping + shift-time reference are optional so pages that haven't
  // been upgraded keep type-checking. The view falls back to "Unassigned"
  // and "—" when missing.
  dutyDsStart?: string | null
  dutyDsEnd?:   string | null
  dutyNsStart?: string | null
  dutyNsEnd?:   string | null
  saKey?:  string
  saName?: string
  // Daily authorized headcount (NOT period guard-days). Falls back to
  // dsAuthHrs/8 when missing so pages that haven't been upgraded still
  // render reasonable numbers.
  dsHeadcount?: number
  nsHeadcount?: number
  // Daily authorized hours per shift (count × hours_per_day, summed across
  // active IDOF rows at the period start). NOT the period total — that's
  // dsAuthHrs/nsAuthHrs which the Deviation columns continue to use.
  dsHrsDaily?: number
  nsHrsDaily?: number
  // Duty-window ↔ IDOF drift verdict (computed in-loader, 0 extra queries).
  // 'drift'   = at least one shift's explicit window disagrees with IDOF hours
  // 'in_sync' = comparable and all shifts agree
  // 'none'    = no explicit window or no contributing IDOF rates (not comparable)
  // Omitted on pages that haven't been upgraded.
  driftStatus?: 'drift' | 'in_sync' | 'none'
  /** "DS 10h ≠ IDOF 12h · NS 22h ≠ IDOF 10h" — only present when driftStatus='drift' */
  driftTooltip?: string
}

type Props = {
  blocks: DetDevBlock[]
  periods: { id: string; start: string; end: string }[]
  periodStart: string
  periodEnd: string
  /** The last finished day the figures cover; null = no day of the period has finished yet. */
  countedThrough: string | null
  /** Closed stores with IDOF hours on days they were closed (left out); named in a note so someone corrects the IDOF. */
  closedStoresWithIdofHours?: { id: string; name: string }[]
  detFilter: string
  shiftFilter: string
  allDetachments: { id: string; name: string }[]
  isAdmin: boolean
  // viewerIsAdmin is the admin tier (isAdminRole), not supervisor — controls
  // whether EditShiftTimesModal short-circuits the proof-photo flow.
  viewerIsAdmin?: boolean
  /** Admin tier with the Clients section. Only then does the closed-store note link to the client pages: their layout
   *  sends everyone else to the dashboard. */
  canOpenClients?: boolean
  userId?: string
  /** When true, render the opt-in "Drift" column in the deviation table
   *  (admin-only; must never be passed to the SA / supervisor callers). */
  showDrift?: boolean
  /** When true, render ResolveDriftRowButton in drift cells. Requires showDrift. */
  canResolveDrift?: boolean
  /** Active drifting store-shifts for the current period. Used to look up
   *  per-row resolve button data. Accept the array; build the map internally
   *  to avoid passing a Map (not serializable) across the RSC boundary. */
  driftingStores?: DriftingStore[]
  /** Master-lists-section edit right (classification axis). Gates the DS/NS
   *  Time-of-Duty click-to-edit trigger in both tables — saveDutyShift (the
   *  admin path behind EditShiftTimesModal) carries requireSectionEdit('master-lists').
   *  Defaults to true so the six existing renderers that don't pass this prop
   *  are unchanged; each caller opts in as it's updated. */
  canEditTimes?: boolean
  /** Set by the loader when the canonical SA keys could not be read: the stores
   *  are listed with their hours but without SA headings, and we say so. */
  saBucketsError?: string | null
  // Server-computed (todayPHT()) — threaded to PeriodFilterChips so it never
  // has to derive "today" from the device clock, which can disagree with the
  // server HTML and fail hydration.
  today: string
}

type EditTarget = {
  detachmentId: string
  detachmentName: string
  shift: 'ds' | 'ns'
  start: string | null
  end: string | null
}

// Frozen first column (SA / detachment name). On a phone it is capped at 40% of
// the viewport and its text wraps, so the data columns stay on screen (it used to
// be ~315 of 390px); from `sm` it is the roomy 240-320px column it always was.
const STICKY_COL_W = 'min-w-[140px] max-w-[40vw] sm:min-w-[240px] sm:max-w-[320px]'

function devCls(dev: number) {
  if (dev < -0.01) return 'text-red-700 font-semibold'
  if (dev > 0.01)  return 'text-green-700 font-semibold'
  return 'text-gray-500'
}

// The deviation breakdown of the shown shifts, summed over the given rows.
function shownGap(blocks: DetDevBlock[], showDS: boolean, showNS: boolean): ShiftGap {
  const sum: ShiftGap = { noRecordHrs: 0, shortHrs: 0, noEndReportHrs: 0, extraHrs: 0 }
  for (const b of blocks) {
    for (const g of [showDS ? b.dsGap : undefined, showNS ? b.nsGap : undefined]) {
      if (!g) continue
      sum.noRecordHrs    += g.noRecordHrs
      sum.shortHrs       += g.shortHrs
      sum.noEndReportHrs += g.noEndReportHrs
      sum.extraHrs       += g.extraHrs
    }
  }
  return sum
}

const GAP_COLUMNS = [
  { key: 'noRecordHrs', label: 'No record', title: 'Authorized shifts with nothing filed', cls: 'text-danger-fg' },
  { key: 'shortHrs',    label: 'Short',     title: 'Filed, but less than authorized',      cls: 'text-danger-fg' },
  { key: 'extraHrs',    label: 'Extra',     title: 'Worked above the authorization',       cls: 'text-success-fg' },
] as const

// 0 (or float noise) reads as a dash.
const hasHrs = (n: number) => n >= 0.05

function fmt(n: number) {
  const s = Math.abs(n).toLocaleString('en-PH', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
  return (n < -0.005 ? '−' : n > 0.005 ? '+' : '') + s
}

export default function ManhoursDeviationView({
  blocks,
  periods,
  periodStart,
  periodEnd,
  countedThrough,
  closedStoresWithIdofHours = [],
  detFilter,
  shiftFilter,
  allDetachments,
  isAdmin,
  viewerIsAdmin = false,
  canOpenClients = false,
  userId = '',
  showDrift = false,
  canResolveDrift = false,
  driftingStores = [],
  canEditTimes = true,
  saBucketsError = null,
  today,
}: Props) {
  // Build a per-detachment lookup: detId → DriftingStore[] (all drifting shifts).
  // This is safe to compute here (client component) from plain-data props.
  const driftStoresByDet = useMemo(() => {
    const m = new Map<string, DriftingStore[]>()
    for (const s of driftingStores) {
      const arr = m.get(s.detachmentId) ?? []
      arr.push(s)
      m.set(s.detachmentId, arr)
    }
    return m
  }, [driftingStores])
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()

  const showDS = shiftFilter !== 'NS'
  const showNS = shiftFilter !== 'DS'

  // Client-side filter — narrows both tables as you type. Doesn't touch
  // the URL because it's transient noise compared to the period/shift
  // filters which round-trip to the server.
  const [nameSearch, setNameSearch] = useState('')

  // Click-to-edit on DS/NS time cells. The same modal used on the Sound-off
  // tab handles both admin (direct save) and SA (proof + approval queue).
  const [editTarget, setEditTarget] = useState<EditTarget | null>(null)

  // Secondary "no IDOF" table is collapsed by default — it's reference info,
  // not the main signal, so it shouldn't crowd the page until the user asks
  // to see it.
  const [showNoAuth, setShowNoAuth] = useState(false)

  // Split detachments into two groups so the main table only shows ones
  // whose deviation actually means something (authorized hours > 0).
  // The rest are listed in a smaller secondary table so admins can spot
  // missing IDOFs without burying the real signal.
  // Sort each bucket by (SA name, group key, detachment name) so stores cluster per SA
  // and the SA section dividers render correctly inside the table.
  const { withAuth, noAuth, noRecords } = useMemo(() => {
    const q = nameSearch.trim().toLowerCase()
    const withA: DetDevBlock[] = []
    const noA: DetDevBlock[] = []
    const silent: DetDevBlock[] = []
    for (const b of blocks) {
      if (q && !b.name.toLowerCase().includes(q)) continue
      // Permanent OR temporary authorization qualifies (owner decision
      // 2026-09-24): a temporary-only augmentation is a real verdict, and so
      // is a store whose permanent line a temporary reduction took to zero.
      if (!hasAuthorization(b, showDS, showNS)) noA.push(b)
      else if (b.noHoursRecorded) silent.push(b)
      else withA.push(b)
    }
    // Keeps each group's rows contiguous (see compareBySaGroup) —
    // "Unassigned" always sinks to the bottom.
    withA.sort(compareBySaGroup); noA.sort(compareBySaGroup); silent.sort(compareBySaGroup)
    return { withAuth: withA, noAuth: noA, noRecords: silent }
  }, [blocks, showDS, showNS, nameSearch])

  // Summary cards reflect only the "with authorized hours" set so the
  // deviation isn't dragged down by the no-IDOF rows.
  const totalAuth   = withAuth.reduce((s, b) => s + (showDS ? b.dsAuthHrs : 0)   + (showNS ? b.nsAuthHrs : 0),   0)
  const totalActual = withAuth.reduce((s, b) => s + (showDS ? b.dsActualHrs : 0) + (showNS ? b.nsActualHrs : 0), 0)
  // Signed authorised temporary hours — augmentation (tenant-paid, +) or
  // temporary reduction (−). SEPARATE from totalAuth (billed, unchanged);
  // the Deviation card is judged against totalAuth + totalTemp (owner
  // decision 2026-09-24).
  const totalTemp = withAuth.reduce((s, b) =>
    s + (showDS ? (b.dsTempHrs ?? 0) : 0) + (showNS ? (b.nsTempHrs ?? 0) : 0), 0)
  const totalDev    = totalActual - (totalAuth + totalTemp)
  const totalGap    = shownGap(withAuth, showDS, showNS)
  // Both follow the name search and the shift filter, like the tables.
  const pendingNotice = pendingShiftNotice([...withAuth, ...noRecords, ...noAuth], showDS, showNS)
  // Every authorized site is without records: the number cards would only say 0.0.
  const nothingToCompare = withAuth.length === 0 && noRecords.length > 0
  // With a shift still left out, a store listed as without authorization may only be waiting for it.
  const waiting = noAuth.filter((b) => (showDS && b.dsPending) || (showNS && b.nsPending)).length
  const noAuthReason = waiting === 0 ? 'no IDOF authorization for this period'
    : waiting === noAuth.length ? 'no authorized hours counted yet'
    : `no authorized hours counted yet; ${waiting} of them still ${waiting === 1 ? 'has' : 'have'} a shift not counted yet`

  function applyFilters(overrides: Record<string, string>) {
    startTransition(() => {
      writeParams((next) => {
        for (const [k, v] of Object.entries(overrides)) {
          if (v) next.set(k, v); else next.delete(k)
        }
      }, { push: true })
    })
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <div>
        <h1 className="text-lg font-semibold text-gray-900">Manhour Deviation</h1>
        <p className="text-sm text-gray-500">
          Authorized vs. actual hours worked per detachment. Period: {periodStart} – {periodEnd}.
          Deviation is judged against permanent + temporary authorization — billed (Auth) hours stay permanent-only.
        </p>
        {countedThrough && countedThrough < periodEnd && (
          <p className="text-sm text-muted-foreground">
            Counted through <PhtDate ymd={countedThrough} />: later shifts are not finished yet.
          </p>
        )}
        {pendingNotice && <p className="text-sm text-muted-foreground">{pendingNotice}</p>}
      </div>

      {/* Top progress bar */}
      {isPending && (
        <div className="fixed top-0 left-0 right-0 h-0.5 bg-blue-600 z-50 animate-pulse" />
      )}

      {/* Filters */}
      <div className={`bg-white border border-gray-200 rounded-lg p-3 sm:p-4 space-y-3 transition-opacity ${isPending ? 'opacity-60' : ''}`}>
        <PeriodFilterChips
          periodStart={periodStart}
          periodEnd={periodEnd}
          isPending={isPending}
          onChange={(start, end) => {
            const updates: Record<string, string> = {}
            if (start !== periodStart) updates.periodStart = start
            if (end   !== periodEnd)   updates.periodEnd   = end
            if (Object.keys(updates).length) applyFilters(updates)
          }}
          today={today}
        />
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-xs uppercase text-gray-500">Shift</span>
            <select
              className={cn(TAP_SELECT_MD, 'rounded border-gray-300 text-base md:text-sm')}
              value={shiftFilter}
              onChange={(e) => applyFilters({ shift: e.target.value })}
            >
              <option value="">DS + NS</option>
              <option value="DS">DS only</option>
              <option value="NS">NS only</option>
            </select>
          </label>

          {isAdmin && allDetachments.length > 1 && (
            <label className="flex flex-col gap-1">
              <span className="text-xs uppercase text-gray-500">Detachment</span>
              <select
                className={cn(TAP_SELECT_MD, 'rounded border-gray-300 text-base md:text-sm')}
                value={detFilter}
                onChange={(e) => applyFilters({ det: e.target.value })}
              >
                <option value="">All</option>
                {allDetachments.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </label>
          )}

          {/* Client-side filter-as-you-type — narrows both tables. */}
          <label className="flex flex-col gap-1 flex-1 min-w-[200px]">
            <span className="text-xs uppercase text-gray-500">Search detachment</span>
            <input
              type="search"
              value={nameSearch}
              onChange={(e) => setNameSearch(e.target.value)}
              placeholder="Type to filter…"
              className={cn(TAP_MD, 'rounded border-gray-300 text-base md:text-sm px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-400')}
            />
          </label>
        </div>
      </div>

      {saBucketsError && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900">
          SA headings could not be loaded; all stores are shown under 'No SA or Detachment Commander' for now.
        </div>
      )}

      {countedThrough === null ? (
        <div className="bg-card border border-border rounded-lg px-4 py-6 text-sm text-muted-foreground text-center">
          No finished shifts in this period yet. Pick a period that includes yesterday or earlier.
        </div>
      ) : (
        <>
        {closedStoresWithIdofHours.length > 0 && (
          <div role="status" className="rounded-lg border border-warning-border bg-warning-bg px-4 py-2 text-sm text-warning-fg break-words">
            {closedStoresWithIdofHours.length} closed {closedStoresWithIdofHours.length === 1 ? 'store has' : 'stores have'} IDOF
            hours on days the store was closed, so those hours are left out:{' '}
            {closedStoresWithIdofHours.map((s, i) => (
              <Fragment key={s.id}>
                {i > 0 && ', '}
                {canOpenClients ? (
                  // tap-ok: inline prose link mid-sentence
                  <Link href={`/dashboard/admin/clients/detachments/${s.id}?tab=manhours`} className="font-medium underline">{s.name}</Link>
                ) : (
                  <span className="font-medium">{s.name}</span>
                )}
              </Fragment>
            ))}
            .{' '}
            {canOpenClients
              ? 'Correct the IDOF dates, or reopen the store if it is running again.'
              : 'Ask the office to correct the IDOF dates, or to reopen the store if it is running again.'}
          </div>
        )}

        {!nothingToCompare && (
          <>
          {/* Summary cards */}
          <div className={`grid grid-cols-2 gap-3 ${Math.abs(totalTemp) > 0.05 ? 'sm:grid-cols-4' : 'sm:grid-cols-3'}`}>
            <StatCard label="Authorized Hours"  value={totalAuth.toFixed(1)}   />
            <StatCard label="Actual Hours"      value={totalActual.toFixed(1)} />
            {Math.abs(totalTemp) > 0.05 && (
              <StatCard
                label={totalTemp > 0 ? 'Augmentation (tenant-paid)' : 'Temporary reduction'}
                value={(totalTemp >= 0 ? '+' : '') + totalTemp.toFixed(1) + ' hrs'}
                tone={totalTemp > 0 ? 'green' : 'red'}
              />
            )}
            <StatCard
              label="Deviation"
              value={(totalDev >= 0 ? '+' : '') + totalDev.toFixed(1) + ' hrs'}
              tone={totalDev < -0.01 ? 'red' : totalDev > 0.01 ? 'green' : undefined}
            />
          </div>

          {/* Why the hours differ: per store, date and shift, so extra hours never hide missing ones. */}
          <div className="space-y-2">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <StatCard label="No duty record" value={totalGap.noRecordHrs.toFixed(1)} tone={hasHrs(totalGap.noRecordHrs) ? 'red' : undefined} />
              <StatCard
                label="Short hours"
                value={totalGap.shortHrs.toFixed(1)}
                tone={hasHrs(totalGap.shortHrs) ? 'red' : undefined}
                sub={hasHrs(totalGap.noEndReportHrs) ? `incl. ${totalGap.noEndReportHrs.toFixed(1)} hrs on shifts missing an end report` : undefined}
              />
              <StatCard label="Extra hours" value={totalGap.extraHrs.toFixed(1)} tone={hasHrs(totalGap.extraHrs) ? 'green' : undefined} />
            </div>
            <p className="text-xs text-muted-foreground">Deviation = extra − no record − short.</p>
          </div>
          </>
        )}

        {/* Main table — detachments WITH authorized manhours */}
        {withAuth.length === 0 && noAuth.length === 0 && noRecords.length === 0 ? (
          <div className="bg-white border border-gray-200 rounded-lg px-4 py-6 text-sm text-gray-500 text-center">
            No data for this period.
          </div>
        ) : (
          <>
            {withAuth.length > 0 && (
              <DeviationTable
                title="Manhour Deviation"
                subtitle={`${withAuth.length} detachment${withAuth.length === 1 ? '' : 's'} with authorized hours this period.`}
                blocks={withAuth}
                showDS={showDS}
                showNS={showNS}
                showDevColumn
                showDrift={showDrift}
                canResolveDrift={canResolveDrift}
                driftStoresByDet={driftStoresByDet}
                onEditShift={setEditTarget}
                canEditTimes={canEditTimes}
              />
            )}
            {noRecords.length > 0 && (
              <Panel title="No hours recorded">
                <p className="text-sm text-muted-foreground">
                  No duty hours were recorded at these sites in this period, so there is nothing to compare.
                </p>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-foreground">
                  {noRecords.map((b) => <li key={b.id} className="break-words">{b.name}</li>)}
                </ul>
              </Panel>
            )}
            {noAuth.length > 0 && (
              <div className="border border-amber-300 rounded-lg overflow-hidden bg-white">
                <button
                  type="button"
                  onClick={() => setShowNoAuth((v) => !v)}
                  aria-expanded={showNoAuth}
                  className={cn(TAP_MD, 'w-full px-4 py-2.5 bg-amber-50 hover:bg-amber-100 border-b border-amber-200 text-left flex items-center justify-between gap-3 transition-colors')}
                >
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold text-amber-900 flex items-center gap-2">
                      <svg className={`h-3.5 w-3.5 transition-transform ${showNoAuth ? 'rotate-90' : ''}`} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                        <path fillRule="evenodd" d="M7.293 4.293a1 1 0 0 1 1.414 0l5 5a1 1 0 0 1 0 1.414l-5 5a1 1 0 0 1-1.414-1.414L11.586 10 7.293 5.707a1 1 0 0 1 0-1.414z" clipRule="evenodd" />
                      </svg>
                      Detachments without authorized manhours
                      <span className="text-xs font-medium text-amber-700 bg-amber-100 border border-amber-200 rounded-full px-2 py-0.5">
                        {noAuth.length}
                      </span>
                    </h2>
                    <p className="text-xs text-gray-500 mt-0.5 ml-5">
                      {noAuth.length} detachment{noAuth.length === 1 ? '' : 's'} with {noAuthReason}.
                    </p>
                  </div>
                  <span className="shrink-0 text-xs font-medium text-amber-700">
                    {showNoAuth ? 'Hide' : 'Show'}
                  </span>
                </button>
                {showNoAuth && (
                  <DeviationTable
                    embedded
                    title="Detachments without authorized manhours"
                    subtitle={`${noAuth.length} detachment${noAuth.length === 1 ? '' : 's'} with ${noAuthReason} — actual hours shown for reference.`}
                    blocks={noAuth}
                    showDS={showDS}
                    showNS={showNS}
                    showDevColumn={false}
                    tone="amber"
                    onEditShift={setEditTarget}
                    canEditTimes={canEditTimes}
                  />
                )}
              </div>
            )}
          </>
        )}
        </>
      )}

      {editTarget && (
        <EditShiftTimesModal
          detachmentId={editTarget.detachmentId}
          detachmentName={editTarget.detachmentName}
          shift={editTarget.shift}
          currentStart={editTarget.start}
          currentEnd={editTarget.end}
          viewerIsAdmin={viewerIsAdmin}
          userId={userId}
          // No onSaved: the modal router.refresh()es itself once per save (one render per click).
          onClose={() => setEditTarget(null)}
        />
      )}
    </div>
  )
}

function DeviationTable({
  title,
  subtitle,
  blocks,
  showDS,
  showNS,
  showDevColumn,
  showDrift = false,
  canResolveDrift = false,
  driftStoresByDet,
  tone,
  onEditShift,
  embedded,
  canEditTimes = true,
}: {
  title: string
  subtitle: string
  blocks: DetDevBlock[]
  showDS: boolean
  showNS: boolean
  showDevColumn: boolean
  /** When true, render the "Drift" column. */
  showDrift?: boolean
  /** When true, render ResolveDriftRowButton in drift cells. */
  canResolveDrift?: boolean
  /** detId → drifting shifts; used to render per-row resolve buttons. */
  driftStoresByDet?: Map<string, DriftingStore[]>
  tone?: 'amber'
  onEditShift: (t: EditTarget) => void
  // When true, skip the outer container chrome (border, rounded corners,
  // title header). The caller is wrapping us in a collapsible card that
  // already provides those.
  embedded?: boolean
  /** See ManhoursDeviationView's Props doc — suppresses the DS/NS Time-of-Duty
   *  click-to-edit trigger when false. */
  canEditTimes?: boolean
}) {
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')

  // SAs collapse individually. Default: all expanded. Toggling the SA header
  // row hides every detachment row in that group but keeps the subtotal row
  // visible so the SA's numbers stay readable at-a-glance.
  const [collapsedSas, setCollapsedSas] = useState<Set<string>>(new Set())
  const toggleSa = (key: string) => setCollapsedSas((prev) => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key); else next.add(key)
    return next
  })
  // Bulk controls so admins reviewing a 500-detachment table can quickly
  // collapse to subtotals-only or expand for full drill-down.
  const collapseAll = () => setCollapsedSas(new Set(blocks.map((b) => b.saKey ?? 'unassigned')))
  const expandAll   = () => setCollapsedSas(new Set())

  const headerBg = tone === 'amber' ? 'bg-amber-50 border-amber-200' : 'bg-white border-gray-200'
  const headerText = tone === 'amber' ? 'text-amber-900' : 'text-gray-900'

  // Sum every column we display. Used twice: per SA (subtotal row) and once
  // across the whole table (grand total row).
  const aggregate = (bs: DetDevBlock[]) => {
    let dsHc = 0, nsHc = 0, dsHr = 0, nsHr = 0
    let dsAuth = 0, dsAct = 0, nsAuth = 0, nsAct = 0
    let dsTemp = 0, nsTemp = 0
    for (const b of bs) {
      dsHc   += b.dsHeadcount ?? b.dsAuthHrs / 8
      nsHc   += b.nsHeadcount ?? b.nsAuthHrs / 8
      dsHr   += b.dsHrsDaily  ?? b.dsAuthHrs
      nsHr   += b.nsHrsDaily  ?? b.nsAuthHrs
      dsAuth += b.dsAuthHrs
      dsAct  += b.dsActualHrs
      nsAuth += b.nsAuthHrs
      nsAct  += b.nsActualHrs
      dsTemp += b.dsTempHrs ?? 0
      nsTemp += b.nsTempHrs ?? 0
    }
    return { dsHc, nsHc, dsHr, nsHr, dsAuth, dsAct, nsAuth, nsAct, dsTemp, nsTemp }
  }
  type Agg = ReturnType<typeof aggregate>

  // Blocks arrive already sorted by SA from the parent, so a single sweep
  // produces consecutive groups without a Map.
  const saGroups = (() => {
    const out: { saKey: string; saName: string; blocks: DetDevBlock[]; agg: Agg }[] = []
    let cur: typeof out[number] | null = null
    for (const b of blocks) {
      const key = b.saKey ?? 'unassigned'
      if (!cur || cur.saKey !== key) {
        cur = { saKey: key, saName: b.saName ?? 'Unassigned', blocks: [], agg: null as unknown as Agg }
        out.push(cur)
      }
      cur.blocks.push(b)
    }
    for (const g of out) g.agg = aggregate(g.blocks)
    return out
  })()
  const grandAgg = aggregate(blocks)

  // Three authorization groups (DAY SHIFT / NIGHT SHIFT / TOTAL = 3+3+2 cols)
  // followed by the DEVIATION group (DS Auth, DS Actual, DS Dev | NS …  |
  // Total Dev). Shift filter hides DS or NS columns inside every group at
  // once; the no-auth secondary table also hides Total Dev (showDevColumn).
  // SA is dropped as a column — the row dividers above each group already
  // label "SA · Name", so a per-row SA column just repeats that label.
  const dsDevCols = showDS ? 3 : 0
  const nsDevCols = showNS ? 3 : 0
  const totalDevCols = showDevColumn ? 1 + GAP_COLUMNS.length : 0
  const driftColCount = showDrift ? 1 : 0
  const devGroupCols = dsDevCols + nsDevCols + totalDevCols + driftColCount

  // Drift-first sort within each SA group. Toggled by clicking the Drift
  // column header. Mirrors the bespoke sort the view already uses (no shared
  // SortControl — the view is a plain <table> with custom sticky headers).
  const [driftSortDir, setDriftSortDir] = useState<'asc' | null>(null)
  function toggleDriftSort() {
    setDriftSortDir((prev) => (prev === 'asc' ? null : 'asc'))
  }

  // Bulk-toggle state: true when every group is currently collapsed (so the
  // "Show all" button is the meaningful action), false when at least one is
  // open. Used to disable the inactive button.
  const allCollapsed = saGroups.length > 0 && saGroups.every((g) => collapsedSas.has(g.saKey))
  const allExpanded  = collapsedSas.size === 0
  const showBulkControls = saGroups.length > 1

  const BulkControls = showBulkControls ? (
    <div className="flex items-center gap-1.5">
      <span className="text-[11px] uppercase tracking-wider text-gray-400 font-medium hidden sm:inline">Detachment rows</span>
      <button
        type="button"
        onClick={collapseAll}
        disabled={allCollapsed}
        className={cn(TAP_MD, `text-[11px] font-medium uppercase tracking-wider rounded px-2 py-1 border transition ${
          allCollapsed
            ? 'bg-gray-50 text-gray-400 border-gray-200 cursor-default'
            : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
        }`)}
        title="Collapse every SA group — show subtotals only"
      >
        Hide all
      </button>
      <button
        type="button"
        onClick={expandAll}
        disabled={allExpanded}
        className={cn(TAP_MD, `text-[11px] font-medium uppercase tracking-wider rounded px-2 py-1 border transition ${
          allExpanded
            ? 'bg-gray-50 text-gray-400 border-gray-200 cursor-default'
            : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
        }`)}
        title="Expand every SA group — show all detachment rows"
      >
        Show all
      </button>
    </div>
  ) : null

  return (
    <div className={embedded
      ? 'bg-white'
      : `border ${tone === 'amber' ? 'border-amber-300' : 'border-gray-200'} rounded-lg overflow-hidden bg-white`
    }>
      {!embedded && (
        <div className={`px-4 py-2.5 border-b ${headerBg} flex flex-wrap items-start justify-between gap-3`}>
          <div className="min-w-0">
            <h2 className={`text-sm font-semibold ${headerText}`}>{title}</h2>
            <p className="text-xs text-gray-500 mt-0.5">{subtitle}</p>
          </div>
          {BulkControls}
        </div>
      )}
      {embedded && BulkControls && (
        <div className="px-4 py-2 border-b border-gray-100 flex items-center justify-end">
          {BulkControls}
        </div>
      )}
      <div className="overflow-auto overscroll-contain max-h-[75dvh]">
        <table className="min-w-full text-[13px] border-separate border-spacing-0">
          {/* SA + Detachment freeze on horizontal scroll. Sticky cells need an
              explicit bg + group-hover override so row hover survives through
              the frozen pane. */}
          <thead className="[&>tr:first-child>th]:sticky [&>tr:first-child>th]:top-0 [&>tr+tr>th]:sticky [&>tr+tr>th]:top-[29px] [&>tr>th]:z-30">
            {/* Row 1 — group bands: DAY SHIFT / NIGHT SHIFT / TOTAL.
                thead variant above makes both header rows sticky-top (row 2
                offset by row 1's ~26px height); frozen-left corner cells below
                bump to !z-40 so the top-left corner wins over the z-30 body. */}
            <tr>
              <th colSpan={1} className={`sticky left-0 !z-40 bg-slate-50 border-b border-slate-200 shadow-[8px_0_8px_-8px_rgba(15,23,42,0.18)] ${STICKY_COL_W}`}></th>
              {showDS && (
                <th colSpan={3} className="px-3 py-1.5 text-center text-[11px] font-bold uppercase tracking-[0.15em] text-blue-800 bg-blue-50 border-b border-blue-200 border-l border-slate-300">
                  Day Shift
                </th>
              )}
              {showNS && (
                <th colSpan={3} className={`px-3 py-1.5 text-center text-[11px] font-bold uppercase tracking-[0.15em] text-purple-800 bg-purple-50 border-b border-purple-200 ${showDS ? 'border-l border-slate-300' : ''}`}>
                  Night Shift
                </th>
              )}
              <th colSpan={2} className="px-3 py-1.5 text-center text-[11px] font-bold uppercase tracking-[0.15em] text-slate-800 bg-slate-100 border-b border-slate-200 border-l border-slate-300">
                Total
              </th>
              {devGroupCols > 0 && (
                <th colSpan={devGroupCols} className="px-3 py-1.5 text-center text-[11px] font-bold uppercase tracking-[0.15em] text-rose-800 bg-rose-50 border-b border-rose-200 border-l border-slate-300">
                  Deviation
                </th>
              )}
            </tr>
            {/* Row 2 — column names under each group */}
            <tr>
              <th className={`sticky left-0 !z-40 text-left px-4 py-2.5 text-[11px] font-semibold text-slate-700 uppercase tracking-wider bg-slate-50 border-b border-slate-200 shadow-[8px_0_8px_-8px_rgba(15,23,42,0.18)] ${STICKY_COL_W}`}>
                Detachment
              </th>
              {showDS && <>
                <th className="px-3 py-2.5 text-right  text-[11px] font-semibold text-blue-700 uppercase tracking-wider whitespace-nowrap bg-blue-50 border-b border-slate-200 border-l border-slate-300">Gds</th>
                <th className="px-3 py-2.5 text-right  text-[11px] font-semibold text-blue-700 uppercase tracking-wider whitespace-nowrap bg-blue-50 border-b border-slate-200">Hrs</th>
                <th className="px-3 py-2.5 text-center text-[11px] font-semibold text-blue-700 uppercase tracking-wider whitespace-nowrap bg-blue-50 border-b border-slate-200">Time of Duty</th>
              </>}
              {showNS && <>
                <th className={`px-3 py-2.5 text-right  text-[11px] font-semibold text-purple-700 uppercase tracking-wider whitespace-nowrap bg-purple-50 border-b border-slate-200 ${showDS ? 'border-l border-slate-300' : ''}`}>Gds</th>
                <th className="px-3 py-2.5 text-right  text-[11px] font-semibold text-purple-700 uppercase tracking-wider whitespace-nowrap bg-purple-50 border-b border-slate-200">Hrs</th>
                <th className="px-3 py-2.5 text-center text-[11px] font-semibold text-purple-700 uppercase tracking-wider whitespace-nowrap bg-purple-50 border-b border-slate-200">Time of Duty</th>
              </>}
              <th className="px-3 py-2.5 text-right  text-[11px] font-semibold text-slate-700 uppercase tracking-wider whitespace-nowrap bg-slate-100 border-b border-slate-200 border-l border-slate-300">Gds</th>
              <th className="px-3 py-2.5 text-right  text-[11px] font-semibold text-slate-700 uppercase tracking-wider whitespace-nowrap bg-slate-100 border-b border-slate-200">Hrs</th>
              {showDS && <>
                <th className="px-3 py-2.5 text-right text-[11px] font-semibold text-blue-700 uppercase tracking-wider whitespace-nowrap bg-rose-50 border-b border-slate-200 border-l border-slate-300">DS Auth</th>
                <th className="px-3 py-2.5 text-right text-[11px] font-semibold text-blue-700 uppercase tracking-wider whitespace-nowrap bg-rose-50 border-b border-slate-200">DS Actual</th>
                {showDevColumn && <th className="px-3 py-2.5 text-right text-[11px] font-semibold text-blue-700 uppercase tracking-wider whitespace-nowrap bg-rose-50 border-b border-slate-200">DS Dev</th>}
              </>}
              {showNS && <>
                <th className={`px-3 py-2.5 text-right text-[11px] font-semibold text-purple-700 uppercase tracking-wider whitespace-nowrap bg-rose-50 border-b border-slate-200 ${showDS ? 'border-l border-slate-300' : 'border-l border-slate-300'}`}>NS Auth</th>
                <th className="px-3 py-2.5 text-right text-[11px] font-semibold text-purple-700 uppercase tracking-wider whitespace-nowrap bg-rose-50 border-b border-slate-200">NS Actual</th>
                {showDevColumn && <th className="px-3 py-2.5 text-right text-[11px] font-semibold text-purple-700 uppercase tracking-wider whitespace-nowrap bg-rose-50 border-b border-slate-200">NS Dev</th>}
              </>}
              {showDevColumn && (
                <th className="px-3 py-2.5 text-right text-[11px] font-semibold text-rose-800 uppercase tracking-wider whitespace-nowrap bg-rose-50 border-b border-slate-200 border-l border-slate-300">Total Dev</th>
              )}
              {showDevColumn && GAP_COLUMNS.map((c) => (
                <th key={c.key} title={c.title} className="px-3 py-2.5 text-right text-xs font-semibold text-rose-800 uppercase tracking-wider whitespace-nowrap bg-rose-50 border-b border-border">{c.label}</th>
              ))}
              {showDrift && (
                <th
                  className="px-3 py-2.5 text-center text-[11px] font-semibold text-amber-800 uppercase tracking-wider whitespace-nowrap bg-amber-50 border-b border-slate-200 border-l border-slate-300"
                  aria-sort={driftSortDir === 'asc' ? 'ascending' : 'none'}
                >
                  <button
                    type="button"
                    onClick={toggleDriftSort}
                    className={cn(TAP_MD, 'inline-flex items-center gap-1 cursor-pointer select-none hover:bg-amber-100 transition-colors rounded px-1 -mx-1')}
                    title="Duty-window vs IDOF drift. Click to sort drift rows first; click again to clear."
                  >
                    Drift
                    {driftSortDir === 'asc' && <span className="text-amber-600">↑</span>}
                  </button>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {saGroups.map((g) => {
              const collapsed = collapsedSas.has(g.saKey)
              return (
                <Fragment key={g.saKey}>
                  {/* SA header / subtotal row — click to collapse the group.
                      Subtotals stay visible whether expanded or collapsed. */}
                  <tr
                    className={cn(TAP_ROW_MD, 'bg-slate-100 cursor-pointer hover:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500')}
                    tabIndex={0}
                    onClick={() => toggleSa(g.saKey)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' && e.key !== ' ') return
                      if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
                      e.preventDefault()
                      toggleSa(g.saKey)
                    }}
                  >
                    <th scope="row"
                        aria-expanded={!collapsed}
                        className={`sticky left-0 z-20 bg-slate-100 hover:bg-slate-200 px-3 py-2 text-left text-[11px] font-bold text-slate-800 uppercase tracking-wider whitespace-normal sm:whitespace-nowrap border-y border-slate-200 shadow-[8px_0_8px_-8px_rgba(15,23,42,0.10)] ${STICKY_COL_W}`}>
                      <span className="inline-flex items-center gap-1.5">
                        <svg className={`h-3 w-3 transition-transform ${collapsed ? '' : 'rotate-90'}`} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                          <path fillRule="evenodd" d="M7.293 4.293a1 1 0 0 1 1.414 0l5 5a1 1 0 0 1 0 1.414l-5 5a1 1 0 0 1-1.414-1.414L11.586 10 7.293 5.707a1 1 0 0 1 0-1.414z" clipRule="evenodd" />
                        </svg>
                        <span>{saGroupLabel(g.saKey, g.saName)}</span>
                        <span className="text-slate-500 font-medium normal-case tracking-normal">({g.blocks.length})</span>
                      </span>
                    </th>
                    <TotalsCells agg={g.agg} gap={shownGap(g.blocks, showDS, showNS)} kind="subtotal" showDS={showDS} showNS={showNS} showDevColumn={showDevColumn} showDrift={showDrift} />
                  </tr>
                  {/* Detachment rows — hidden when the SA group is collapsed.
                      When driftSortDir is 'asc', drift rows bubble to the top
                      of each SA group (stable — ties keep original order). */}
                  {!collapsed && (driftSortDir === 'asc'
                    ? [...g.blocks].sort((a, b) =>
                        (a.driftStatus === 'drift' ? 0 : 1) - (b.driftStatus === 'drift' ? 0 : 1)
                      )
                    : g.blocks
                  ).map((b) => {
                    const dsGds = b.dsHeadcount ?? b.dsAuthHrs / 8
                    const nsGds = b.nsHeadcount ?? b.nsAuthHrs / 8
                    const dsHrs = b.dsHrsDaily ?? b.dsAuthHrs
                    const nsHrs = b.nsHrsDaily ?? b.nsAuthHrs
                    const totalGds = (showDS ? dsGds : 0) + (showNS ? nsGds : 0)
                    const totalHrs = (showDS ? dsHrs : 0) + (showNS ? nsHrs : 0)
                    // Judged against permanent + temporary authorization (owner
                    // decision 2026-09-24) — dsAuthHrs/nsAuthHrs (billed) themselves
                    // stay unchanged; only the deviation verdict adds the temp figure.
                    const dsTemp = b.dsTempHrs ?? 0
                    const nsTemp = b.nsTempHrs ?? 0
                    const dsDev = b.dsActualHrs - (b.dsAuthHrs + dsTemp)
                    const nsDev = b.nsActualHrs - (b.nsAuthHrs + nsTemp)
                    const totalBDev = (showDS ? dsDev : 0) + (showNS ? nsDev : 0)
                    const gap = shownGap([b], showDS, showNS)
                    const dsTime = b.dutyDsStart && b.dutyDsEnd
                      ? `${formatTime12(b.dutyDsStart)} – ${formatTime12(b.dutyDsEnd)}` : '—'
                    const nsTime = b.dutyNsStart && b.dutyNsEnd
                      ? `${formatTime12(b.dutyNsStart)} – ${formatTime12(b.dutyNsEnd)}` : '—'
                    // Sticky bg MUST be fully opaque — `/60` (or any alpha) lets the
                    // scrollable columns underneath bleed through the frozen cell on
                    // hover, which looks like a ghost row at the row's left edge.
                    const stickyBodyBase = 'bg-white group-hover:bg-blue-50 border-b border-slate-100'
                    const stickyBodyEdge = 'shadow-[8px_0_8px_-8px_rgba(15,23,42,0.12)]'
                    return (
                      <tr key={b.id} className="group">
                        <td className={`sticky left-0 z-10 ${stickyBodyBase} ${stickyBodyEdge} px-4 ${padY} font-medium ${STICKY_COL_W}`}>
                          <Link
                            href={`/dashboard/admin/clients/detachments/${b.id}?tab=manhours`}
                            className={cn(TAP_MD, 'text-blue-700 hover:text-blue-900 hover:underline block break-words sm:truncate')}
                            title="Open IDOF authorization"
                          >
                            {b.name}
                          </Link>
                        </td>
                        {showDS && <>
                          <td className={`px-3 ${padY} text-right tabular-nums text-slate-800 bg-blue-50/20 group-hover:bg-blue-50/60 border-b border-slate-100 border-l border-slate-200`}>{dsGds > 0 ? dsGds.toFixed(1) : '—'}</td>
                          <td className={`px-3 ${padY} text-right tabular-nums text-slate-800 bg-blue-50/20 group-hover:bg-blue-50/60 border-b border-slate-100`}>{dsHrs > 0 ? dsHrs.toFixed(1) : '—'}</td>
                          <EditableTimeCell
                            label={dsTime}
                            tint="blue"
                            padY={padY}
                            onClick={canEditTimes ? () => onEditShift({
                              detachmentId: b.id, detachmentName: b.name,
                              shift: 'ds', start: b.dutyDsStart ?? null, end: b.dutyDsEnd ?? null,
                            }) : undefined}
                          />
                        </>}
                        {showNS && <>
                          <td className={`px-3 ${padY} text-right tabular-nums text-slate-800 bg-purple-50/20 group-hover:bg-blue-50/60 border-b border-slate-100 ${showDS ? 'border-l border-slate-300' : 'border-l border-slate-200'}`}>{nsGds > 0 ? nsGds.toFixed(1) : '—'}</td>
                          <td className={`px-3 ${padY} text-right tabular-nums text-slate-800 bg-purple-50/20 group-hover:bg-blue-50/60 border-b border-slate-100`}>{nsHrs > 0 ? nsHrs.toFixed(1) : '—'}</td>
                          <EditableTimeCell
                            label={nsTime}
                            tint="purple"
                            padY={padY}
                            onClick={canEditTimes ? () => onEditShift({
                              detachmentId: b.id, detachmentName: b.name,
                              shift: 'ns', start: b.dutyNsStart ?? null, end: b.dutyNsEnd ?? null,
                            }) : undefined}
                          />
                        </>}
                        <td className={`px-3 ${padY} text-right tabular-nums font-semibold text-slate-900 bg-slate-100/50 group-hover:bg-blue-50/60 border-b border-slate-100 border-l border-slate-300`}>{totalGds > 0 ? totalGds.toFixed(1) : '—'}</td>
                        <td className={`px-3 ${padY} text-right tabular-nums font-semibold text-slate-900 bg-slate-100/50 group-hover:bg-blue-50/60 border-b border-slate-100`}>{totalHrs > 0 ? totalHrs.toFixed(1) : '—'}</td>
                        {showDS && <>
                          <td className={`px-3 ${padY} text-right tabular-nums text-slate-700 bg-rose-50/10 group-hover:bg-blue-50/60 border-b border-slate-100 border-l border-slate-300`}>
                            {b.dsAuthHrs.toFixed(1)}
                            <TempLabel value={dsTemp} />
                          </td>
                          <td className={`px-3 ${padY} text-right tabular-nums text-slate-700 bg-rose-50/10 group-hover:bg-blue-50/60 border-b border-slate-100`}>{b.dsActualHrs.toFixed(1)}</td>
                          {showDevColumn && <td className={`px-3 ${padY} text-right tabular-nums bg-rose-50/10 group-hover:bg-blue-50/60 border-b border-slate-100 ${devCls(dsDev)}`}>{fmt(dsDev)}</td>}
                        </>}
                        {showNS && <>
                          <td className={`px-3 ${padY} text-right tabular-nums text-slate-700 bg-rose-50/10 group-hover:bg-blue-50/60 border-b border-slate-100 border-l border-slate-300`}>
                            {b.nsAuthHrs.toFixed(1)}
                            <TempLabel value={nsTemp} />
                          </td>
                          <td className={`px-3 ${padY} text-right tabular-nums text-slate-700 bg-rose-50/10 group-hover:bg-blue-50/60 border-b border-slate-100`}>{b.nsActualHrs.toFixed(1)}</td>
                          {showDevColumn && <td className={`px-3 ${padY} text-right tabular-nums bg-rose-50/10 group-hover:bg-blue-50/60 border-b border-slate-100 ${devCls(nsDev)}`}>{fmt(nsDev)}</td>}
                        </>}
                        {showDevColumn && (
                          <td className={`px-3 ${padY} text-right bg-rose-50/10 group-hover:bg-blue-50/60 border-b border-slate-100 border-l border-slate-300`}>
                            <DevPill value={totalBDev} />
                          </td>
                        )}
                        {showDevColumn && GAP_COLUMNS.map((c) => (
                          <td key={c.key} className={`px-3 ${padY} text-right tabular-nums bg-rose-50/10 group-hover:bg-blue-50/60 border-b border-border ${hasHrs(gap[c.key]) ? c.cls : 'text-muted-foreground'}`}>
                            {hasHrs(gap[c.key]) ? gap[c.key].toFixed(1) : '—'}
                          </td>
                        ))}
                        {showDrift && (() => {
                          const status = b.driftStatus
                          const stores = driftStoresByDet?.get(b.id) ?? []
                          return (
                            <td className={`px-3 ${padY} text-center bg-amber-50/10 group-hover:bg-blue-50/60 border-b border-slate-100 border-l border-slate-300`}>
                              {status === 'drift' ? (
                                <div className="flex flex-col items-center gap-1">
                                  <span
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800 ring-1 ring-inset ring-amber-300"
                                    title={b.driftTooltip ?? 'Duty window ≠ authorized IDOF hours'}
                                  >
                                    ⚠ Drift
                                  </span>
                                  {canResolveDrift && stores.map((s) => (
                                    <ResolveDriftRowButton key={`${s.detachmentId}:${s.shift}`} store={s} />
                                  ))}
                                </div>
                              ) : status === 'in_sync' ? (
                                <span className="text-emerald-600 text-xs" title="Duty window matches IDOF hours">✓</span>
                              ) : (
                                <span className="text-slate-400 text-xs" title="Not comparable (no explicit window or no IDOF)">—</span>
                              )}
                            </td>
                          )
                        })()}
                      </tr>
                    )
                  })}
                </Fragment>
              )
            })}
            {/* Grand total — across every detachment in this table. */}
            {blocks.length > 0 && (
              <tr className="bg-slate-200/70">
                <th scope="row" className={`sticky left-0 z-20 bg-slate-200/70 px-3 py-2.5 text-left text-[11px] font-bold text-slate-900 uppercase tracking-wider whitespace-normal sm:whitespace-nowrap border-t-2 border-slate-400 border-b border-slate-300 shadow-[8px_0_8px_-8px_rgba(15,23,42,0.18)] ${STICKY_COL_W}`}>
                  Grand Total <span className="text-slate-600 font-medium normal-case tracking-normal">({blocks.length})</span>
                </th>
                <TotalsCells agg={grandAgg} gap={shownGap(blocks, showDS, showNS)} kind="grand" showDS={showDS} showNS={showNS} showDevColumn={showDevColumn} showDrift={showDrift} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// Row of summary cells used by both the SA-subtotal row and the grand-total
// row. `kind` controls visual weight (subtotal = light, grand = bolder).
function TotalsCells({
  agg, gap, kind, showDS, showNS, showDevColumn, showDrift = false,
}: {
  agg: { dsHc: number; nsHc: number; dsHr: number; nsHr: number; dsAuth: number; dsAct: number; nsAuth: number; nsAct: number; dsTemp: number; nsTemp: number }
  gap: ShiftGap
  kind: 'subtotal' | 'grand'
  showDS: boolean
  showNS: boolean
  showDevColumn: boolean
  showDrift?: boolean
}) {
  const totalGds = (showDS ? agg.dsHc : 0) + (showNS ? agg.nsHc : 0)
  const totalHrs = (showDS ? agg.dsHr : 0) + (showNS ? agg.nsHr : 0)
  // Judged against permanent + temporary authorization (owner decision
  // 2026-09-24) — agg.dsAuth/nsAuth (billed) stay unchanged.
  const dsDev    = agg.dsAct - (agg.dsAuth + agg.dsTemp)
  const nsDev    = agg.nsAct - (agg.nsAuth + agg.nsTemp)
  const tDev     = (showDS ? dsDev : 0) + (showNS ? nsDev : 0)

  const baseCell  = kind === 'grand'
    ? 'px-3 py-2.5 text-right tabular-nums font-bold text-slate-900 border-t-2 border-slate-400 border-b border-slate-300'
    : 'px-3 py-2 text-right tabular-nums font-semibold text-slate-800 border-y border-slate-200'
  const dashCell  = kind === 'grand'
    ? 'px-3 py-2.5 text-center text-slate-500 border-t-2 border-slate-400 border-b border-slate-300'
    : 'px-3 py-2 text-center text-slate-400 border-y border-slate-200'
  const dsBg   = kind === 'grand' ? 'bg-blue-100/60'   : 'bg-blue-50/40'
  const nsBg   = kind === 'grand' ? 'bg-purple-100/60' : 'bg-purple-50/40'
  const tBg    = kind === 'grand' ? 'bg-slate-300/40'  : 'bg-slate-200/60'
  const devBg  = kind === 'grand' ? 'bg-rose-100/40'   : 'bg-rose-50/30'
  const devCellBase = kind === 'grand'
    ? 'px-3 py-2.5 text-right tabular-nums font-bold border-t-2 border-slate-400 border-b border-slate-300'
    : 'px-3 py-2 text-right tabular-nums font-semibold border-y border-slate-200'

  return (
    <>
      {showDS && <>
        <td className={`${baseCell} ${dsBg} border-l border-slate-300`}>{agg.dsHc > 0 ? agg.dsHc.toFixed(1) : '—'}</td>
        <td className={`${baseCell} ${dsBg}`}>{agg.dsHr > 0 ? agg.dsHr.toFixed(1) : '—'}</td>
        <td className={`${dashCell} ${dsBg}`}>—</td>
      </>}
      {showNS && <>
        <td className={`${baseCell} ${nsBg} border-l border-slate-300`}>{agg.nsHc > 0 ? agg.nsHc.toFixed(1) : '—'}</td>
        <td className={`${baseCell} ${nsBg}`}>{agg.nsHr > 0 ? agg.nsHr.toFixed(1) : '—'}</td>
        <td className={`${dashCell} ${nsBg}`}>—</td>
      </>}
      <td className={`${baseCell} ${tBg} border-l border-slate-300`}>{totalGds > 0 ? totalGds.toFixed(1) : '—'}</td>
      <td className={`${baseCell} ${tBg}`}>{totalHrs > 0 ? totalHrs.toFixed(1) : '—'}</td>
      {showDS && <>
        <td className={`${baseCell} ${devBg} border-l border-slate-300`}>
          {agg.dsAuth.toFixed(1)}
          <TempLabel value={agg.dsTemp} />
        </td>
        <td className={`${baseCell} ${devBg}`}>{agg.dsAct.toFixed(1)}</td>
        {showDevColumn && <td className={`${devCellBase} ${devBg} ${devCls(dsDev)}`}>{fmt(dsDev)}</td>}
      </>}
      {showNS && <>
        <td className={`${baseCell} ${devBg} border-l border-slate-300`}>
          {agg.nsAuth.toFixed(1)}
          <TempLabel value={agg.nsTemp} />
        </td>
        <td className={`${baseCell} ${devBg}`}>{agg.nsAct.toFixed(1)}</td>
        {showDevColumn && <td className={`${devCellBase} ${devBg} ${devCls(nsDev)}`}>{fmt(nsDev)}</td>}
      </>}
      {showDevColumn && (
        <td className={`${kind === 'grand' ? 'px-3 py-2.5 border-t-2 border-slate-400 border-b border-slate-300' : 'px-3 py-2 border-y border-slate-200'} text-right ${devBg} border-l border-slate-300`}>
          <DevPill value={tDev} />
        </td>
      )}
      {showDevColumn && GAP_COLUMNS.map((c) => (
        <td key={c.key} className={`${devCellBase} ${devBg} ${hasHrs(gap[c.key]) ? c.cls : 'text-muted-foreground'}`}>
          {hasHrs(gap[c.key]) ? gap[c.key].toFixed(1) : '—'}
        </td>
      ))}
      {showDrift && (
        <td className={`${kind === 'grand' ? 'px-3 py-2.5 border-t-2 border-slate-400 border-b border-slate-300' : 'px-3 py-2 border-y border-slate-200'} text-center bg-amber-50/20 border-l border-slate-300 text-slate-400 text-xs`}>
          —
        </td>
      )}
    </>
  )
}

function StatCard({ label, value, tone, sub }: { label: string; value: string; tone?: 'red' | 'green'; sub?: string }) {
  const cls = tone === 'red' ? 'text-red-700' : tone === 'green' ? 'text-green-700' : 'text-gray-900'
  return (
    <div className="bg-white border border-gray-200 rounded-lg px-4 py-3">
      <div className="text-xs uppercase text-gray-500 tracking-wide">{label}</div>
      <div className={`text-2xl font-bold mt-0.5 ${cls}`}>{value}</div>
      {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
    </div>
  )
}

// Click-to-edit shift-time cell. Renders as a button so it's keyboard-
// reachable and announces correctly to screen readers; pencil icon appears
// on hover to signal editability without crowding the read-only state.
// `tint` picks the cell background to match its shift group (DAY = blue,
// NIGHT = purple). Default is neutral slate.
function EditableTimeCell({
  label, onClick, leftBorder, tint, padY,
}: { label: string; onClick?: () => void; leftBorder?: boolean; tint?: 'blue' | 'purple'; padY: string }) {
  const bg = tint === 'blue'   ? 'bg-blue-50/20'
           : tint === 'purple' ? 'bg-purple-50/20'
           :                     'bg-slate-50/40'
  // No onClick means the viewer's classification can't edit master-lists —
  // render the same label as plain, non-interactive text (no button, no
  // hover/edit affordance) rather than a disabled button.
  if (!onClick) {
    return (
      <td className={`p-0 ${bg} border-b border-slate-100 ${leftBorder ? 'border-l border-slate-300' : ''}`}>
        <div className={`w-full h-full px-3 ${padY} flex items-center justify-center text-center tabular-nums text-slate-700 whitespace-nowrap`}>
          {label}
        </div>
      </td>
    )
  }
  return (
    <td className={`p-0 ${bg} group-hover:bg-blue-50/60 border-b border-slate-100 ${leftBorder ? 'border-l border-slate-300' : ''}`}>
      <button
        type="button"
        onClick={onClick}
        className={cn(TAP_MD, `w-full h-full px-3 ${padY} inline-flex items-center justify-center gap-1.5 text-center tabular-nums text-slate-700 hover:text-blue-700 hover:bg-blue-50/60 transition-colors cursor-pointer whitespace-nowrap`)}
        title="Click to edit duty time"
      >
        <span>{label}</span>
        <svg className="opacity-0 group-hover:opacity-60 h-3 w-3" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
          <path d="M13.586 3.586a2 2 0 1 1 2.828 2.828l-.793.793-2.828-2.828.793-.793zm-2.207 2.207L4 13.172V16h2.828l7.379-7.379-2.828-2.828z" />
        </svg>
      </button>
    </td>
  )
}

// Deviation pill — pairs color with a directional glyph so the cue isn't
// color-alone (WCAG color-not-only). Used for the Total Dev column which is
// the metric the eye should land on.
// Separate labelled line under an Auth cell for the signed temporary figure —
// "Augmentation (tenant-paid)" (positive) / "Temporary reduction" (negative).
// Hidden when 0 (the common case: no temporary IDOF lines active). Never
// changes the Auth value itself (billed, permanent-only, unchanged).
function TempLabel({ value }: { value: number }) {
  if (Math.abs(value) <= 0.05) return null
  const positive = value > 0
  return (
    <div className={`text-[10px] font-medium leading-tight mt-0.5 whitespace-normal ${positive ? 'text-emerald-600' : 'text-amber-600'}`}>
      {fmt(value)} {positive ? 'Augmentation (tenant-paid)' : 'Temporary reduction'}
    </div>
  )
}

function DevPill({ value }: { value: number }) {
  const neg = value < -0.01
  const pos = value > 0.01
  const tone = neg
    ? 'bg-red-50 text-red-700 ring-1 ring-inset ring-red-200'
    : pos
      ? 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200'
      : 'bg-slate-100 text-slate-500 ring-1 ring-inset ring-slate-200'
  const arrow = neg ? '▼' : pos ? '▲' : '•'
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold tabular-nums ${tone}`}>
      <span aria-hidden="true">{arrow}</span>
      <span>{fmt(value)}</span>
    </span>
  )
}
