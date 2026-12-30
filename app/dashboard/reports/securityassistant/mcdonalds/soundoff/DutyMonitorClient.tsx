'use client'

import { useState, useMemo, useEffect, useTransition, Suspense, Fragment } from 'react'
import Link from 'next/link'
import DateFilter from '@/app/dashboard/reports/securityassistant/mcdonalds/inspection/DateFilter'
import SoundoffCellCard, { type SoundoffSummary } from '@/components/reports/dmc/SoundoffCellCard'
import { ReusedPhotoIdsProvider } from '@/components/reports/dmc/ReusedPhotoBadge'
import EditShiftTimesModal from '@/components/reports/EditShiftTimesModal'
import SoundoffScopeToggle from '../../_shared/SoundoffScopeToggle'
import UnmatchedSoundoffsNotice from '../../_shared/UnmatchedSoundoffsNotice'
import type { UnmatchedSoundoff, HiddenActiveStore } from '../../_shared/soundoff-page-data'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import PullToRefresh from '@/components/admin/queue-page/PullToRefresh'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import BoardClock from '../../_shared/BoardClock'
import { countCoverage, storeCoverage, type Viewing } from '../../_shared/shift-coverage'
import { LastNightLine, ShiftStatusBlock, filingText } from '../../_shared/shift-status'
import type { ShiftStatus, ShiftView } from '@/lib/soundoff/shift-board'
import { formatPhtTimeMs } from '@/lib/datetime/pht'
import GroupHeaderLabel from '@/components/store-groups/GroupHeaderLabel'
import MoveToGroupButton from '@/components/store-groups/MoveToGroupButton'
import { UNGROUPED_LABEL } from '@/lib/store-groups/label'
import type { GroupRef, MoveTarget } from '@/lib/store-groups/types'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

type EditTarget = {
  detachmentId: string
  detachmentName: string
  shift: 'ds' | 'ns'
  start: string | null
  end: string | null
}

type OnDutyGuard = { name: string; startTime: string | null; shift: string }
type SoundoffSnapshot = ({
  time: string
  guardName: string
  guardId: string
  id: string
  type: 'start' | 'end' | 'day_off'
  shift: 'DS' | 'NS' | null
  hoursRendered: number | null
  photoUrl: string | null
  photoSource: 'camera' | 'picker' | null
  photoLostAt?: string | null
  photoLostReason?: string | null
  photoReused?: boolean
  byStaff?: boolean
  latitude: number | null
  longitude: number | null
  updatedAt: string | null
  submittedById: string
  submittedByName: string | null
  lastEditedById: string | null
  lastEditedByName: string | null
  editReasonCode: string | null
  editReasonDetail: string | null
  prior: { type: 'start' | 'end' | 'day_off' | null; shift: 'DS' | 'NS' | null; hoursRendered: number | null } | null
  extensionDetail: { prescribed: number; actual: number; minutesPastEnd?: number | null } | null
  undertimeDetail: { prescribed: number; actual: number } | null
}) | null
type SnapItem = NonNullable<SoundoffSnapshot>
type IdofSourceLine = {
  shift: 'day' | 'night'
  postType: 'permanent' | 'temporary'
  requestType: 'increase' | 'decrease'
  dayCount: number
  hoursPerDay: number | null
  startDate: string | null
  endDate: string | null
}
type RequiredBreakdown = {
  total: number
  base: number
  temp: number
  actual: number
  staticCount: number
  drift: boolean
  sourceLines: IdofSourceLine[]
}
type DetachmentStatus = {
  id: string; name: string
  dsCount: number; nsCount: number
  dsHrsLabel: string; nsHrsLabel: string
  dsTimeRange: string; nsTimeRange: string
  dsStart: string | null; dsEnd: string | null
  nsStart: string | null; nsEnd: string | null
  dsHoursPerDay: number; nsHoursPerDay: number
  dsDriftTip: string | null
  nsDriftTip: string | null
  onDutyGuards: OnDutyGuard[]
  dayOffGuards: string[]
  dsStartList: SnapItem[]
  dsEndList:   SnapItem[]
  nsStartList: SnapItem[]
  nsEndList:   SnapItem[]
  dsStatus: ShiftStatus
  nsStatus: ShiftStatus
  dsShift: ShiftView
  nsShift: ShiftView
  lastNight: ShiftView | null
  dsUirCount: number
  nsUirCount: number
  dsRequired: RequiredBreakdown
  nsRequired: RequiredBreakdown
}
type GroupSection = { group: GroupRef | null; detachments: DetachmentStatus[] }
type SASection = { saKey: string; saName: string; groups: GroupSection[]; targets: MoveTarget[] }
type SAGroup = {
  saKey: string; saName: string
  guards: {
    guardName: string; detachmentName: string; submittedAt: string
    lastStart: { time: string; branchName: string } | null
    lastEnd:   { time: string; branchName: string } | null
  }[]
}
interface Props {
  saSections: SASection[]
  saGroups: SAGroup[]
  dayOffTotal: number
  today: string
  dateValue: string
  // Which day is viewed, the request's instant, and the next moment a status changes by time alone.
  viewing: Viewing
  nowMs: number
  nextChangeAt: number | null
  // Display-level admin (admin OR supervisor). Drives detachment links,
  // expand-row affordances, etc. Does NOT bypass shift-time approval.
  isAdmin: boolean
  // The admin tier (isAdminRole). Only this can save shift times directly;
  // everyone else (including supervisors) goes through the approval queue.
  userIsAdminTier: boolean
  // Classification axis — narrows an admin-tier user whose classification denies
  // Master Lists writes. Always true for non-admins (mixed form computed at
  // the page), so it never affects SA/supervisor visibility.
  canEditMasterLists: boolean
  // Auth user id — needed for SA browser-direct upload of the proof photo
  // when submitting a shift-time change request.
  userId: string
  // Detachment IDs the viewer can request changes on (their SA assignments).
  // Empty for the admin tier (they use userIsAdminTier instead).
  saDetachmentIds?: string[]
  // The viewer's own employee ids (canonical uuids, loaded by viewerOwnEmployeeIds; [] for the admin tier): the card hides the Create buttons the server refuses on their own record.
  ownEmployeeIds?: string[]
  // Sound-offs filed today at stores the grid doesn't render (terminated /
  // no-IDOF) and a count of active stores hidden only for a missing IDOF.
  unmatchedSoundoffs?: UnmatchedSoundoff[]
  hiddenActiveNoIdof?: HiddenActiveStore[]
  // Admin tier with master-lists edit, or an SA supervising this client. Gates the group
  // rename editor and Move (spec §7.1); a supervisor never gets them.
  canEditGroups: boolean
  // Head SA only: "My stores / All McDonald's" switch. `mine` is a server-read param (plain data across the boundary).
  scopeToggle?: { isHead: boolean; mine: boolean }
  // Sound-off ids carrying a reused photo, streamed by the page: only the opened card's badge waits on it, never the grid.
  reusedPhotoIds?: Promise<string[]>
}

const STATUS_DOT: Record<string, string> = {
  full: 'bg-green-500', partial: 'bg-amber-400', none: 'bg-red-500', idle: 'bg-muted-foreground',
}
const STATUS_BADGE: Record<string, string> = {
  full:    'bg-green-100 text-green-800 border border-green-200',
  partial: 'bg-amber-100 text-amber-800 border border-amber-200',
  none:    'bg-red-100 text-red-800 border border-red-200',
  idle:    'bg-muted text-muted-foreground border border-border',
}
const STATUS_LABEL: Record<string, string> = { full: 'Full', partial: 'Partial', none: 'No Guard', idle: 'No shift now' }

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila' })
}

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}

export default function DutyMonitorClient({ saSections, saGroups, dayOffTotal, today, dateValue, viewing, nowMs, nextChangeAt, isAdmin, userIsAdminTier, canEditMasterLists, userId, saDetachmentIds = [], ownEmployeeIds = [], unmatchedSoundoffs = [], hiddenActiveNoIdof = [], canEditGroups, scopeToggle, reusedPhotoIds }: Props) {
  const editableScope = useMemo(() => new Set(saDetachmentIds), [saDetachmentIds])
  const [editTarget, setEditTarget] = useState<EditTarget | null>(null)
  // The admin tier can edit any detachment's shift times directly; everyone
  // else (SA + supervisor) needs to be SA-assigned to that detachment so
  // the request goes through the approval queue. Scope and classification
  // are different axes — canEditMasterLists is always true for non-admins
  // (mixed form at the page), so this conjunct only ever narrows an admin.
  function canEditDetachment(id: string): boolean {
    return (userIsAdminTier || editableScope.has(id)) && canEditMasterLists
  }
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [saFilter, setSaFilter] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [expandedSAs, setExpandedSAs] = useState<Set<string>>(new Set())
  const [, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  // Card target — populated when user clicks a Sound-off cell. Same
  // SoundoffCellCard the DMC pivot uses; mounted with hideDtrFooter
  // because there's no backing dtr_entries row on this surface.
  const [cardTarget, setCardTarget] = useState<{
    guardId: string
    detachmentId: string
    guardName: string
    workDate: string
    detachmentName: string
    initialTab: 'start' | 'end'
    startSummary: SoundoffSummary | null
    endSummary: SoundoffSummary | null
    dayOffSummary: SoundoffSummary | null
  } | null>(null)

  function snapshotToSummary(s: SoundoffSnapshot): SoundoffSummary | null {
    if (!s) return null
    return {
      id: s.id,
      type: s.type,
      shift: s.shift,
      hoursRendered: s.hoursRendered,
      photoUrl: s.photoUrl,
      photoSource: s.photoSource,
      photoLostAt: s.photoLostAt ?? null,
      photoLostReason: s.photoLostReason ?? null,
      photoReused: s.photoReused,
      latitude: s.latitude,
      longitude: s.longitude,
      submittedAt: s.time,
      updatedAt: s.updatedAt,
      submittedById: s.submittedById,
      submittedByName: s.submittedByName,
      lastEditedById: s.lastEditedById,
      lastEditedByName: s.lastEditedByName,
      editReasonCode: s.editReasonCode,
      editReasonDetail: s.editReasonDetail,
      prior: s.prior,
      extensionDetail: s.extensionDetail,
      undertimeDetail: s.undertimeDetail,
    }
  }

  function openCardForSnap(d: DetachmentStatus, shift: 'DS' | 'NS', tab: 'start' | 'end', clicked: SnapItem) {
    const starts = shift === 'DS' ? d.dsStartList : d.nsStartList
    const ends   = shift === 'DS' ? d.dsEndList   : d.nsEndList
    // The duty the clicked row belongs to, by its exact ids: one guard can have two duties on a shift.
    const duties = (shift === 'DS' ? d.dsShift : d.nsShift).duties
    const duty = duties.find((x) => x.startId === clicked.id || x.endId === clicked.id)
    // A staff End that matched no Start opens on its own.
    const startSnap: SoundoffSnapshot = duty ? starts.find((s) => s.id === duty.startId) ?? null : null
    const endSnap:   SoundoffSnapshot = ends.find((s) => s.id === (duty ? duty.endId : clicked.id)) ?? null
    const workDate = duty?.workDate ?? duties.find((x) => x.unmatchedStaffEndId === clicked.id)?.workDate ?? dateValue
    setCardTarget({
      guardId: clicked.guardId,
      detachmentId: d.id,
      guardName: clicked.guardName,
      workDate,
      detachmentName: d.name,
      initialTab: tab,
      startSummary: snapshotToSummary(startSnap),
      endSummary:   snapshotToSummary(endSnap),
      dayOffSummary: null,
    })
  }
  function handleCardClose(refresh: boolean) {
    setCardTarget(null)
    if (refresh) void safeRefresh({ startTransition })
  }

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300)
    return () => clearTimeout(t)
  }, [search])

  const q = debouncedSearch.toLowerCase()
  const filteredSections = useMemo(() => {
    let sections = saSections
    if (saFilter) sections = sections.filter((sec) => sec.saKey === saFilter)
    if (!q) return sections
    return sections
      .map((sec) => ({
        ...sec,
        groups: sec.groups
          .map((grp) => ({
            ...grp,
            detachments: grp.detachments.filter((d) => d.name.toLowerCase().includes(q)),
          }))
          .filter((grp) => grp.detachments.length > 0),
      }))
      .filter((sec) => sec.groups.length > 0 || sec.saName.toLowerCase().includes(q))
  }, [saSections, q, saFilter])

  function toggleSa(key: string) {
    setExpandedSAs((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key); else next.add(key)
      return next
    })
  }

  const allSaKeys = filteredSections.map((sec) => sec.saKey)
  const allExpanded = allSaKeys.length > 0 && allSaKeys.every((k) => expandedSAs.has(k))
  function toggleAllSas() {
    setExpandedSAs(allExpanded ? new Set() : new Set(allSaKeys))
  }

  // When searching, treat all matching SA groups as expanded so results are visible
  const effectiveExpandedSAs = useMemo(() => {
    if (!q) return expandedSAs
    return new Set(allSaKeys)
  }, [q, expandedSAs, allSaKeys])

  function saSummary(groups: SASection['groups']) {
    const c = countCoverage(groups.flatMap((g) => g.detachments), viewing)
    return { branches: c.totalStores, full: c.fullCount, partial: c.partialCount, none: c.noneCount }
  }

  const displayStats = useMemo(
    () => countCoverage(filteredSections.flatMap((sec) => sec.groups.flatMap((g) => g.detachments)), viewing),
    [filteredSections, viewing],
  )

  return (
    <PullToRefresh onRefresh={async () => { await safeRefresh() }}>
    <div className="min-h-dvh bg-gray-50">
      <BoardClock nowMs={nowMs} nextChangeAt={nextChangeAt} />
      {cardTarget && (
        <ReusedPhotoIdsProvider ids={reusedPhotoIds}>
        <SoundoffCellCard
          target={{
            guardId: cardTarget.guardId,
            detachmentId: cardTarget.detachmentId,
            guardName: cardTarget.guardName,
            workDate: cardTarget.workDate,
            detachmentName: cardTarget.detachmentName,
            flagType: null,
            startSoundoff: cardTarget.startSummary,
            endSoundoff: cardTarget.endSummary,
            dayOffSoundoff: cardTarget.dayOffSummary,
          }}
          revalidatePath={`/dashboard/reports/securityassistant/mcdonalds/soundoff${dateValue ? `?date=${dateValue}` : ''}`}
          onClose={handleCardClose}
          hideDtrFooter
          initialTab={cardTarget.initialTab}
          // Without `viewer` the card permits every action and leaves the refusal to the server. editGuardSoundoffWithReason now also admits a
          // covering supervisor inside the cover window (batch C), so the card must be told who is looking: admin tier, or an SA / supervisor
          // at their OWN sites (saDetachmentIds = getSaActionableDetachmentIds — never coverage), or the row's own reporter.
          viewer={{ userId, isAdmin: userIsAdminTier, saDetachmentIds, ownEmployeeIds }}
        />
        </ReusedPhotoIdsProvider>
      )}
      {/* Header */}
      <div style={{ backgroundColor: '#0F172A' }} className="px-6 py-4">
        <div className="max-w-full mx-auto flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h1 className="text-lg font-bold text-white tracking-wide uppercase">McDo Sound-off</h1>
            <div className="flex items-center gap-2 mt-1 flex-wrap">
              <p className="text-base font-semibold text-slate-200">{today}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {scopeToggle?.isHead && (
              <Suspense fallback={null}>
                <SoundoffScopeToggle isHead mine={scopeToggle.mine} allLabel="All McDonald's" />
              </Suspense>
            )}
            <Suspense fallback={
              // tap-ok: Suspense fallback placeholder only — readOnly, replaced by
              // the real interactive DateFilter almost immediately
              <input type="date" defaultValue={dateValue} readOnly
                className="border border-gray-600 text-sm px-3 py-1.5 rounded-lg text-gray-300 bg-slate-700" />
            }>
              <DateFilter currentDate={dateValue} />
            </Suspense>
            {viewing === 'today' && (
              // ewds-ok: on the existing dark header, beside the date
              <span className="text-xs text-slate-300">As of {formatPhtTimeMs(nowMs).replace(/^0/, '')}</span>
            )}
          </div>
        </div>
      </div>

      <div className="max-w-full mx-auto px-4 py-6 space-y-6">
        {/* Stat cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: 'Branches',      value: displayStats.totalStores,  color: 'bg-blue-50 border-blue-200 text-blue-900' },
            { label: 'Full Coverage', value: displayStats.fullCount,    color: displayStats.fullCount > 0    ? 'bg-green-50 border-green-200 text-green-900'  : 'bg-gray-50 border-gray-200 text-gray-800' },
            { label: 'Partial',       value: displayStats.partialCount, color: displayStats.partialCount > 0 ? 'bg-amber-50 border-amber-200 text-amber-900'  : 'bg-gray-50 border-gray-200 text-gray-800' },
            { label: 'No Guard',      value: displayStats.noneCount,    color: displayStats.noneCount > 0    ? 'bg-red-50 border-red-200 text-red-900'        : 'bg-gray-50 border-gray-200 text-gray-800' },
          ].map((c) => (
            <div key={c.label} className={`rounded-xl border px-4 py-3 ${c.color}`}>
              <p className="text-2xl font-bold">{c.value}</p>
              <p className="text-xs font-medium mt-0.5 opacity-75">{c.label}</p>
            </div>
          ))}
        </div>

        {viewing === 'today' && displayStats.idleCount > 0 && (
          <p className="-mt-4 text-xs text-muted-foreground">
            {displayStats.idleCount === 1 ? '1 store has' : `${displayStats.idleCount} stores have`} no shift running now
          </p>
        )}

        <UnmatchedSoundoffsNotice
          unmatched={unmatchedSoundoffs}
          hiddenActiveNoIdof={hiddenActiveNoIdof}
          canOpenDetachments={isAdmin}
        />

        {/* SA filter + Search branch */}
        <div className="flex flex-wrap gap-2">
          <select
            value={saFilter}
            onChange={(e) => setSaFilter(e.target.value)}
            className={`border border-gray-300 rounded-lg px-3 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white text-gray-700 ${TAP_SELECT_MD}`}
          >
            <option value="">All SAs</option>
            {saSections.map((sec) => (
              <option key={sec.saKey} value={sec.saKey}>
                {sec.saName}
              </option>
            ))}
          </select>
          <input
            type="search"
            placeholder="Search branch..."
            enterKeyHint="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className={`w-full sm:w-64 border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
          />
          <button
            onClick={toggleAllSas}
            className={`border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white hover:bg-gray-50 text-gray-700 inline-flex items-center ${TAP_MD}`}
          >
            {allExpanded ? 'Collapse all' : 'Expand all'}
          </button>
        </div>

        {/* SA sections — desktop table */}
        <div className="hidden md:block space-y-4">
          {filteredSections.map(({ saKey, saName, groups, targets }) => {
            const key = saKey
            const isOpen = effectiveExpandedSAs.has(key)
            const summary = saSummary(groups)
            return (
              <div key={key}>
                {/* SA label — sticky to the top of the page. Fixed 44px so
                    the thead's sticky offset (top: 44 / 80 below) abuts
                    cleanly with no transition gap. The button uses
                    rounded-t-lg + border-b-0 so it visually fuses with
                    the table wrapper below (which gets rounded-b-xl +
                    border-t-0). No margin between them.

                    tap-ok: the `style={{ height: 44 }}` above already IS the
                    44px target, and it has to stay an exact inline pixel value
                    because the thead's sticky offset is computed from it — a
                    TAP_* class would either duplicate it or fight it. */}
                <button
                  type="button"
                  onClick={() => toggleSa(key)}
                  style={{ height: 44 }}
                  className={`w-full bg-white hover:bg-gray-100 text-left sticky top-0 z-30 shadow-sm border border-gray-200 ${isOpen ? 'rounded-t-lg border-b-0' : 'rounded-lg'}`}
                >
                  <div className="flex items-stretch h-full w-full">
                    <div
                      style={{ position: 'sticky', left: 240, backgroundColor: 'white' }}
                      className="flex items-center gap-2 px-2 py-2 shrink-0"
                    >
                      <span className="text-xs text-gray-500 w-4">{isOpen ? '▼' : '▶'}</span>
                      <div className="w-1 h-5 rounded-full bg-blue-600" />
                      <span className="text-sm font-bold text-gray-800">{saName}</span>
                      <span className="text-xs text-gray-400">{summary.branches} branch{summary.branches !== 1 ? 'es' : ''}</span>
                      <span className="flex gap-2 text-xs ml-2">
                        {summary.full > 0 && <span className="text-green-700">● {summary.full} full</span>}
                        {summary.partial > 0 && <span className="text-amber-700">● {summary.partial} partial</span>}
                        {summary.none > 0 && <span className="text-red-700">● {summary.none} no guard</span>}
                      </span>
                    </div>
                  </div>
                </button>

                {isOpen && (
                <div className="bg-white rounded-b-xl border border-t-0 border-gray-200 shadow-sm">
                  <div>
                  {/* `border-collapse: separate` is required for sticky <th>
                      to work in WebKit/Blink — `border-collapse` (default
                      here) silently breaks sticky. Sticky is also blocked by
                      `overflow:hidden` on any ancestor, so this wrapper uses
                      no overflow clipping (rounded corners on the outer div
                      still look fine). */}
                  <table className="w-full text-sm" style={{ borderCollapse: 'separate', borderSpacing: 0 }}>
                    <thead>
                      {/* Sticky offsets line up with the 44px SA-name button
                          above. Band row at top:44; leaf-label row at top:80
                          (44 + 36 band-row height). Sticky is applied to each
                          <th> directly because Safari ignores it on <tr>. */}
                      <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
                        <th rowSpan={2} style={{ position: 'sticky', top: 44, left: 240, zIndex: 25, backgroundColor: '#0F172A' }} className="min-w-44 text-center px-4 py-3 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">BRANCH</th>
                        <th colSpan={5} style={{ position: 'sticky', top: 44, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-4 py-2 text-xs font-bold uppercase tracking-widest border border-white/10">DAY SHIFT</th>
                        <th colSpan={5} style={{ position: 'sticky', top: 44, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-4 py-2 text-xs font-bold uppercase tracking-widest border border-white/10">NIGHT SHIFT</th>
                      </tr>
                      <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">STATUS</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">REQUIRED</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">START</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">END</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">UIR</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">STATUS</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">REQUIRED</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">START</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">END</th>
                        <th style={{ position: 'sticky', top: 80, zIndex: 21, backgroundColor: '#0F172A' }} className="text-center px-3 py-2 text-xs font-bold uppercase tracking-widest border border-white/10 align-middle">UIR</th>
                      </tr>
                    </thead>
                    <tbody>
                      {groups.map(({ group, detachments }) => (
                        <Fragment key={group ? `grp-${group.storeGroup}` : 'grp-ungrouped'}>
                          {/* Group sub-header */}
                          <tr style={{ backgroundColor: '#1D4ED8' }}>
                            <td colSpan={11} className="px-4 py-2">
                              {group
                                ? <GroupHeaderLabel group={group} canEdit={canEditGroups} variant="desktop" />
                                : <span className="text-xs font-bold text-white uppercase tracking-widest">{UNGROUPED_LABEL}</span>}
                            </td>
                          </tr>
                          {detachments.map((d) => {
                            const isExpanded = expandedId === d.id
                            const uirHrefDS = `/dashboard/reports/securityassistant/uir?detachment=${d.id}&date=${dateValue}&shift=DS`
                            const uirHrefNS = `/dashboard/reports/securityassistant/uir?detachment=${d.id}&date=${dateValue}&shift=NS`
                            return (
                              <Fragment key={d.id}>
                                <tr
                                  // tap-ok: the target is the whole detachment row,
                                  // not a control in it. A <tr> has no box to grow
                                  // (`min-height` on a table-row loses to the cells'
                                  // own content) and the row is already well over
                                  // 44px from its cell padding + detachment name and
                                  // shift columns. The nested Link and snap/edit
                                  // buttons are sized individually and stopPropagation.
                                  key={d.id}
                                  tabIndex={0}
                                  onClick={() => setExpandedId(isExpanded ? null : d.id)}
                                  onKeyDown={(e) => {
                                    if (e.key !== 'Enter' && e.key !== ' ') return
                                    // Nested detachment Link + Move/snap/edit buttons already
                                    // stopPropagation on click; mirror that for keydown so
                                    // Enter/Space on them doesn't also toggle the row.
                                    if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
                                    e.preventDefault()
                                    setExpandedId(isExpanded ? null : d.id)
                                  }}
                                  aria-expanded={isExpanded}
                                  className="hover:bg-gray-50 cursor-pointer transition-colors border-t border-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
                                >
                                  <td style={{ position: 'sticky', left: 240, zIndex: 15, backgroundColor: 'white' }} className="px-4 py-3 font-medium text-gray-900 align-top border-r border-gray-200">
                                    {isAdmin ? (
                                      // `TAP_MD` is INERT here for the same reason as the snap
                                      // button and the time chip below: this row only ever renders
                                      // inside the `hidden md:block` desktop grid, so there is no
                                      // box to size below `md` and from `md` up the constant
                                      // reverts — the row does NOT grow at any width. Constant
                                      // rather than a desktop-only opt-out marker; that claim has
                                      // shipped FALSE twice (#1004, #1009). The anchor sits in
                                      // flow content inside its `<td>`, so it needs
                                      // `inline-flex items-center` for the min-height to bind if
                                      // this is ever rendered on a phone, and `md:inline` keeps
                                      // the desktop cell byte-identical.
                                      <Link
                                        href={`/dashboard/admin/clients/detachments/${d.id}`}
                                        className={`inline-flex items-center md:inline text-blue-600 hover:text-blue-800 hover:underline ${TAP_MD}`}
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        {d.name}
                                      </Link>
                                    ) : d.name}
                                    {canEditGroups && (
                                      <span className="ml-2 inline-block" onClick={(e) => e.stopPropagation()}>
                                        <MoveToGroupButton detachmentId={d.id} currentGroup={group?.storeGroup ?? null} targets={targets} triggerLabel="Move" title="Move to another group" />
                                      </span>
                                    )}
                                    <LastNightLine view={d.lastNight} />
                                  </td>

                                  {/* DAY SHIFT */}
                                  <td className="px-2 py-3 text-center align-top"><ShiftStatusBlock view={d.dsShift} isToday={viewing === 'today'} /></td>
                                  <RequiredGdsCell shift={d.dsShift} req={d.dsRequired} timeRange={d.dsTimeRange} hoursPerDay={d.dsHoursPerDay}
                                    onEditTimes={canEditDetachment(d.id)
                                      ? () => setEditTarget({ detachmentId: d.id, detachmentName: d.name, shift: 'ds', start: d.dsStart, end: d.dsEnd })
                                      : undefined} windowDriftTip={d.dsDriftTip} />
                                  <SoundoffSnapCell onDate={dateValue} snaps={d.dsStartList} accent="green" onSnapClick={(s) => openCardForSnap(d, 'DS', 'start', s)} />
                                  <SoundoffSnapCell onDate={dateValue} snaps={d.dsEndList}   accent="green" endVariant onSnapClick={(s) => openCardForSnap(d, 'DS', 'end',   s)} />
                                  <UirCountCell count={d.dsUirCount} href={uirHrefDS} />

                                  {/* NIGHT SHIFT */}
                                  <td className="px-2 py-3 text-center align-top"><ShiftStatusBlock view={d.nsShift} isToday={viewing === 'today'} /></td>
                                  <RequiredGdsCell shift={d.nsShift} req={d.nsRequired} timeRange={d.nsTimeRange} hoursPerDay={d.nsHoursPerDay}
                                    onEditTimes={canEditDetachment(d.id)
                                      ? () => setEditTarget({ detachmentId: d.id, detachmentName: d.name, shift: 'ns', start: d.nsStart, end: d.nsEnd })
                                      : undefined} windowDriftTip={d.nsDriftTip} />
                                  <SoundoffSnapCell onDate={dateValue} snaps={d.nsStartList} accent="indigo" onSnapClick={(s) => openCardForSnap(d, 'NS', 'start', s)} />
                                  <SoundoffSnapCell onDate={dateValue} snaps={d.nsEndList}   accent="indigo" endVariant onSnapClick={(s) => openCardForSnap(d, 'NS', 'end',   s)} />
                                  <UirCountCell count={d.nsUirCount} href={uirHrefNS} />
                                </tr>
                                {isExpanded && d.dayOffGuards.length > 0 && (
                                  <tr key={`${d.id}-exp`} className="bg-slate-50">
                                    <td colSpan={11} className="px-6 py-3">
                                      <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Day-Offs</p>
                                      <div className="flex flex-wrap gap-2">
                                        {d.dayOffGuards.map((name, i) => (
                                          <span key={i} className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-blue-50 text-blue-800 border border-blue-200">
                                            {name}
                                          </span>
                                        ))}
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            )
                          })}
                        </Fragment>
                      ))}
                      {groups.length === 0 && (
                        <tr>
                          <td colSpan={11} className="px-4 py-6 text-center text-sm text-gray-400">No branches found.</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                  </div>
                </div>
                )}
              </div>
            )
          })}
          {filteredSections.length === 0 && (
            <p className="text-center text-gray-400 py-10 text-sm">No branches found.</p>
          )}
        </div>

        {/* Mobile cards */}
        <div className="md:hidden space-y-4">
          {filteredSections.map(({ saKey, saName, groups, targets }) => {
            const key = saKey
            const isOpen = effectiveExpandedSAs.has(key)
            const summary = saSummary(groups)
            return (
            <div key={key} className="space-y-2">
              {/* SA label — clickable */}
              <button
                type="button"
                onClick={() => toggleSa(key)}
                className={`w-full flex items-center gap-2 text-left px-2 py-1.5 rounded-lg hover:bg-gray-100 ${TAP_MD}`}
              >
                <span className="text-xs text-gray-500 w-4">{isOpen ? '▼' : '▶'}</span>
                <div className="w-1 h-5 rounded-full bg-blue-600" />
                <span className="text-sm font-bold text-gray-800">{saName}</span>
                <span className="text-xs text-gray-400 ml-auto">{summary.branches}</span>
              </button>
              {isOpen && groups.map(({ group, detachments }) => (
                <div key={group ? `grp-${group.storeGroup}` : 'grp-ungrouped'} className="space-y-2">
                  {/* Group sub-header */}
                  <div style={{ backgroundColor: '#1D4ED8' }} className="rounded-lg px-3 py-1.5">
                    {group
                      ? <GroupHeaderLabel group={group} canEdit={canEditGroups} variant="mobile" />
                      : <span className="text-xs font-bold text-white uppercase tracking-widest">{UNGROUPED_LABEL}</span>}
                  </div>
                  {detachments.map((d) => {
                    const coverage = storeCoverage(d, viewing)
                    const st = coverage.state
                    const isExpanded = expandedId === d.id
                    return (
                      <div key={d.id} className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-sm">
                        {/* tap-ok: already ~60px — `py-3` around two stacked
                            text lines (branch name + DS/NS hours). Content, not
                            a min-height, is what sizes this one. */}
                        <button
                          type="button"
                          onClick={() => setExpandedId(isExpanded ? null : d.id)}
                          className="w-full text-left px-4 py-3 flex items-center justify-between gap-2"
                        >
                          <div>
                            <p className="font-medium text-gray-900 text-sm">{d.name}</p>
                            <LastNightLine view={d.lastNight} />
                            <p className="text-xs text-gray-500">
                              {d.dsHrsLabel && `DS: ${d.dsHrsLabel}`}
                              {d.dsHrsLabel && d.nsHrsLabel && ' · '}
                              {d.nsHrsLabel && `NS: ${d.nsHrsLabel}`}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-sm font-mono font-semibold text-gray-700">
                              {coverage.have}/{coverage.required}
                            </span>
                            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${STATUS_BADGE[st]}`}>
                              <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT[st]}`} />
                              {STATUS_LABEL[st]}
                            </span>
                          </div>
                        </button>
                        {canEditGroups && (
                          <div className="px-4 pb-2 -mt-1">
                            <span onClick={(e) => e.stopPropagation()}>
                              <MoveToGroupButton detachmentId={d.id} currentGroup={group?.storeGroup ?? null} targets={targets} triggerLabel="Move" title="Move to another group" />
                            </span>
                          </div>
                        )}
                        {isExpanded && (
                          <div className="border-t border-gray-100 px-4 py-3 space-y-2">
                            {d.onDutyGuards.length > 0 ? d.onDutyGuards.map((g, i) => (
                              <div key={i} className="flex items-center gap-2 text-sm">
                                <span className={`w-2 h-2 rounded-full shrink-0 ${g.shift === 'DS' ? 'bg-green-500' : 'bg-indigo-500'}`} />
                                <span className="font-medium text-gray-800">{g.name}</span>
                                <span className="text-xs text-gray-500">{g.shift}{g.startTime && ` · ${filingText(g.startTime, false)}`}</span>
                              </div>
                            )) : (
                              <p className="text-sm text-gray-400 italic">{viewing === 'past' ? 'No guards reported.' : 'No guards on duty.'}</p>
                            )}
                            {d.dayOffGuards.length > 0 && (
                              <div className="pt-1 border-t border-gray-100">
                                <p className="text-xs text-gray-400 font-medium mb-1">Day-Off</p>
                                <div className="flex flex-wrap gap-1.5">
                                  {d.dayOffGuards.map((name, i) => (
                                    <span key={i} className="text-xs px-2 py-0.5 rounded-full bg-blue-50 text-blue-800 border border-blue-200">{name}</span>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
            )
          })}
        </div>

        {/* Day-off panel */}
        {dayOffTotal > 0 && (
          <div className="rounded-xl border border-gray-200 bg-white overflow-hidden shadow-sm">
            {/* Panel header */}
            <div style={{ backgroundColor: '#0F172A' }} className="px-5 py-3">
              <p className="text-sm font-bold text-white uppercase tracking-widest">Confirmed Day-Off</p>
              <p className="text-xs text-slate-400 mt-0.5">{today}</p>
            </div>

            {/* SA groups */}
            <div className="divide-y divide-gray-100">
              {saGroups.map((group) => (
                <div key={group.saKey} className="px-5 py-4">
                  {/* SA section header */}
                  <div className="flex items-center gap-2 mb-3">
                    <div className="w-1 h-4 rounded-full bg-blue-600 shrink-0" />
                    <span className="text-xs font-bold text-gray-700 uppercase tracking-wide">{group.saName}</span>
                    <span className="ml-auto text-xs text-gray-400 bg-gray-100 px-2 py-0.5 rounded-full">
                      {group.guards.length} day-off{group.guards.length !== 1 ? 's' : ''}
                    </span>
                  </div>

                  {/* Guard rows */}
                  <ScrollHintRow className="rounded-lg border border-blue-100">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-blue-50 border-b border-blue-100">
                          <th rowSpan={2} className="text-center px-3 py-2 text-xs font-bold text-blue-700 uppercase tracking-wide align-middle border-r border-blue-100">Guard</th>
                          <th rowSpan={2} className="text-center px-3 py-2 text-xs font-bold text-blue-700 uppercase tracking-wide align-middle border-r border-blue-100">Branch</th>
                          <th rowSpan={2} className="text-center px-3 py-2 text-xs font-bold text-blue-700 uppercase tracking-wide align-middle border-r border-blue-100 whitespace-nowrap">Time Confirmed</th>
                          <th colSpan={2} className="text-center px-3 py-1.5 text-xs font-bold text-blue-700 uppercase tracking-wide align-middle">Last Sound-Off</th>
                        </tr>
                        <tr className="bg-blue-50 border-b border-blue-100">
                          <th className="text-center px-3 py-1.5 text-xs font-bold text-blue-700 uppercase tracking-wide border-l border-blue-100 whitespace-nowrap align-middle">Start of Duty</th>
                          <th className="text-center px-3 py-1.5 text-xs font-bold text-blue-700 uppercase tracking-wide border-l border-blue-100 whitespace-nowrap align-middle">End of Duty</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.guards.map((g, i) => (
                          <tr key={i} className={`border-b border-blue-50 last:border-b-0 ${i % 2 === 0 ? 'bg-white' : 'bg-blue-50/30'}`}>
                            <td className="px-3 py-2.5 text-center font-semibold text-gray-900 border-r border-blue-50">{g.guardName}</td>
                            <td className="px-3 py-2.5 text-center text-gray-600 border-r border-blue-50">{g.detachmentName}</td>
                            <td className="px-3 py-2.5 text-center text-gray-700 font-medium border-r border-blue-50 whitespace-nowrap">{fmtTime(g.submittedAt)}</td>
                            <td className="px-3 py-2.5 text-center border-l border-blue-50">
                              {g.lastStart ? (
                                <>
                                  <p className="font-semibold text-gray-800">{g.lastStart.branchName}</p>
                                  <p className="text-gray-500">{fmtDate(g.lastStart.time)} · {fmtTime(g.lastStart.time)}</p>
                                </>
                              ) : <span className="text-gray-300">—</span>}
                            </td>
                            <td className="px-3 py-2.5 text-center border-l border-blue-50">
                              {g.lastEnd ? (
                                <>
                                  <p className="font-semibold text-gray-800">{g.lastEnd.branchName}</p>
                                  <p className="text-gray-500">{fmtDate(g.lastEnd.time)} · {fmtTime(g.lastEnd.time)}</p>
                                </>
                              ) : <span className="text-gray-300">—</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollHintRow>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {editTarget && (
        <EditShiftTimesModal
          detachmentId={editTarget.detachmentId}
          detachmentName={editTarget.detachmentName}
          shift={editTarget.shift}
          currentStart={editTarget.start}
          currentEnd={editTarget.end}
          viewerIsAdmin={userIsAdminTier}
          userId={userId}
          onClose={() => setEditTarget(null)}
        />
      )}
    </div>
    </PullToRefresh>
  )
}

// Sound-off snapshot cell — renders one row per guard who filed a
// sound-off of this (shift, type) so multi-guard branches no longer hide
// the second submission. Click any row to open the per-guard review card.
function SoundoffSnapCell({
  snaps, accent, onDate, endVariant = false, onSnapClick,
}: {
  onDate: string
  snaps: SnapItem[]
  accent: 'green' | 'indigo'
  endVariant?: boolean
  onSnapClick?: (s: SnapItem) => void
}) {
  if (!snaps || snaps.length === 0) {
    return (
      <td className="px-2 py-3 text-center text-xs align-top">
        <span className="text-gray-300">—</span>
      </td>
    )
  }
  const dotColor = accent === 'green' ? 'bg-green-500' : 'bg-indigo-500'
  return (
    <td className="px-2 py-3 text-xs align-top whitespace-nowrap">
      <div className="space-y-1">
        {snaps.map((snap) => (
          // `TAP_MD` is INERT: this is the `hidden md:block` desktop grid, so
          // below `md` there is no control to size and from `md` up it reverts —
          // the row does NOT grow at any width. Constant rather than
          // a desktop-only opt-out marker; that claim has shipped FALSE twice (#1004,
          // #1009). See RankedSection.tsx's SortHeader.
          <button
            key={snap.id}
            type="button"
            onClick={(e) => { e.stopPropagation(); onSnapClick?.(snap) }}
            className={`flex items-start gap-1.5 text-left hover:bg-blue-50 -mx-1 px-1 py-0.5 rounded transition-colors w-full ${TAP_MD}`}
            title="Click to review sound-off"
          >
            <span className={`mt-1 w-1.5 h-1.5 rounded-full shrink-0 ${endVariant ? 'bg-gray-400' : dotColor}`} />
            <div className="leading-tight">
              <p className="font-medium text-gray-800 hover:text-blue-700">{snap.guardName}</p>
              <p className="text-gray-400">{filingText(snap.time, !!snap.byStaff, onDate)}</p>
            </div>
          </button>
        ))}
      </div>
    </td>
  )
}

// Required Gds cell — actual / total ratio, with breakdown and tooltip.
// Color: green when actual >= total, amber when over (extra guards), red
// when under, gray when total = 0. Drift chip surfaces masterlist
// inconsistency between detachments.ds_count and the IDOF base.
function RequiredGdsCell({ shift, req, timeRange, hoursPerDay, onEditTimes, windowDriftTip }: { shift: ShiftView; req: RequiredBreakdown; timeRange: string; hoursPerDay: number; onEditTimes?: () => void; windowDriftTip?: string | null }) {
  const { total, actual, base, temp, drift, staticCount, sourceLines } = req
  if (total === 0) {
    return <td className="px-2 py-3 text-center text-xs text-gray-300 align-top">—</td>
  }
  let ratioCls = 'text-gray-700'
  if (actual < total && !shift.needsAction) ratioCls = 'text-foreground'
  else if (actual === 0) ratioCls = 'text-red-600 font-bold'
  else if (actual < total) ratioCls = 'text-red-600 font-semibold'
  else if (actual > total) ratioCls = 'text-amber-700 font-semibold'
  else ratioCls = 'text-green-700 font-semibold'

  const tooltipParts: string[] = []
  tooltipParts.push(`Authorized: ${total} · ${shift.over ? 'Reported' : 'On duty'}: ${actual}`)
  if (base > 0) tooltipParts.push(`• Permanent (IDOF): ${base}`)
  // temp is SIGNED: + augmentation, − temporary reduction (authorizedGdsBreakdown).
  if (temp > 0) tooltipParts.push(`• Temporary (IDOF): +${temp} augmentation`)
  else if (temp < 0) tooltipParts.push(`• Temporary (IDOF): −${-temp} reduction`)
  if (drift) tooltipParts.push(`⚠ Masterlist count (${staticCount}) differs from IDOF (${base})`)
  for (const line of sourceLines) {
    const dur = line.startDate || line.endDate
      ? `${line.startDate ?? '—'} → ${line.endDate ?? '∞'}`
      : 'open-ended'
    tooltipParts.push(
      `IDOF ${line.requestType} ${line.dayCount} ${line.postType} ${line.shift} (${line.hoursPerDay ?? '?'}h/d, ${dur})`,
    )
  }
  const tooltip = tooltipParts.join('\n')

  // The time-range chip becomes a button when the viewer can edit. The
  // ratio line above stays static so the cell click area stays small and
  // doesn't conflict with the row-expand click.
  // `TAP_MD` is INERT here for the same reason as the snap button above —
  // the `hidden md:block` grid never renders below `md`, and a bare <button>
  // is UA `inline-block`, so the min-height binds if it ever does.
  const timeChip = onEditTimes ? (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onEditTimes() }}
      className={`text-[10px] text-blue-600 hover:text-blue-800 hover:underline mt-0.5 leading-tight ${TAP_MD}`}
      title="Edit shift times"
    >
      {timeRange} · {windowDriftTip
        ? <span title={windowDriftTip} className="bg-yellow-300 text-yellow-900 px-1 rounded font-semibold">{hoursPerDay}h ⚠</span>
        : <>{hoursPerDay}h</>}
    </button>
  ) : (
    <div className="text-[10px] text-gray-500 mt-0.5 leading-tight">
      {timeRange} · {windowDriftTip
        ? <span title={windowDriftTip} className="bg-yellow-300 text-yellow-900 px-1 rounded font-semibold">{hoursPerDay}h ⚠</span>
        : <>{hoursPerDay}h</>}
    </div>
  )

  return (
    <td className="px-2 py-3 text-center text-xs align-top whitespace-nowrap" title={tooltip}>
      <div className={`tabular-nums ${ratioCls}`}>{actual}/{total}</div>
      {timeChip}
      {temp !== 0 && (
        <div className="text-[10px] text-gray-500 mt-0.5 leading-tight">
          {base > 0 && <span>{base}</span>}
          {temp > 0 && <span className="text-purple-600"> +{temp}t</span>}
          {temp < 0 && <span className="text-amber-700"> −{-temp}t</span>}
        </div>
      )}
      {drift && (
        <div className="text-[10px] text-amber-700 mt-0.5 leading-tight" title={`Masterlist says ${staticCount}; IDOF says ${base}`}>
          ⚠ drift
        </div>
      )}
    </td>
  )
}

// UIR count cell linking to the queue filtered by detachment + date + shift.
function UirCountCell({ count, href }: { count: number; href: string }) {
  if (count === 0) {
    return (
      <td className="px-2 py-3 text-center text-xs text-gray-300 align-top">—</td>
    )
  }
  return (
    <td className="px-2 py-3 text-center text-xs align-top">
      {/* `TAP_MD` is INERT here for the same reason as the two controls
          above; the Link already carries `inline-flex`, so it binds as-is. */}
      <Link
        href={href}
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-orange-50 text-orange-700 border border-orange-200 hover:bg-orange-100 font-semibold ${TAP_MD}`}
        onClick={(e) => e.stopPropagation()}
        title={`${count} UIR${count === 1 ? '' : 's'} for this shift`}
      >
        ⚠ {count}
      </Link>
    </td>
  )
}
