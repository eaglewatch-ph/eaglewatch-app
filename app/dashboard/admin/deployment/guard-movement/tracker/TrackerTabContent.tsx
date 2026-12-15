'use client'

import { useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import TrackerSection from './TrackerSection'
import { useTrackerSort } from './useTrackerSort'
import type { Row } from '../GuardMovementSection'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import ViewToggle from '@/components/ui/ViewToggle'
import { useListView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import GroupFilterChips from '@/components/movements/GroupFilterChips'
import { Button } from '@/components/ui/button'
import MarkReturnedBar from './MarkReturnedBar'
import BackfillDialog from './BackfillDialog'
import type { BackfillTarget } from './backfill'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import { useUrlParams } from '@/lib/use-url-params'
import { sortTrackerRows, TRACKER_SORT_OPTIONS } from './sort'
import MobileSort from '@/components/tables/MobileSortSelect'
import type { SortState } from '@/lib/movements/sort-state'
import { isBulkSelectable } from './row-display'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const NO_MATCH = 'No guards match these filters.'

type GroupKey = 'needs-action' | 'returning-today' | 'notice-sent' | 'discipline' | 'on-leave' | 'no-record'

const GROUPS: ReadonlyArray<{
  key: GroupKey
  label: string
  title: string
  sortHint: string
  empty: string
  tone: 'green' | 'amber' | 'red' | 'orange' | 'violet'
}> = [
  { key: 'needs-action',    label: 'Needs action',                   title: 'Needs action: overdue or AWOL unverified', sortHint: 'Longest out first',  empty: 'No overdue guards — all leaves are on track.', tone: 'orange' },
  { key: 'returning-today', label: 'Returning today',                title: 'Returning today',                          sortHint: 'Soonest return first', empty: 'Nobody is due back today.',                   tone: 'green' },
  { key: 'notice-sent',     label: 'AWOL notice sent',               title: 'AWOL notice sent',                         sortHint: 'Longest out first',  empty: 'No guards with an AWOL notice sent.',          tone: 'violet' },
  { key: 'discipline',      label: 'Discipline and return requests', title: 'Discipline and return requests',           sortHint: 'Longest out first',  empty: 'No active discipline or return-to-duty cases.', tone: 'red' },
  { key: 'on-leave',        label: 'On leave',                       title: 'On leave',                                 sortHint: 'Soonest return first', empty: 'No guards on leave right now.',               tone: 'amber' },
  { key: 'no-record',       label: 'No record on file',              title: 'No record on file',                        sortHint: 'Longest out first',  empty: 'Every out guard has a record on file.',        tone: 'amber' },
]

const GROUP_KEYS = new Set<string>(GROUPS.map((g) => g.key))

/** The selected group, from the URL: ?group=, with the old ?missing=1 as an alias for "No record on file". */
function groupFromParams(group: string | null, missing: string | null): GroupKey {
  if (group && GROUP_KEYS.has(group)) return group as GroupKey
  return missing === '1' ? 'no-record' : 'needs-action'
}

export default function TrackerTabContent({
  returningTodayRows,
  onLeaveRows,
  overdueRows,
  noticeSentRows,
  disciplineRows,
  detachments,
  isSuperAdmin = false,
  canEdit = true,
  canActOnAutoFiledResignation = false,
  filtersActive = false,
  today,
}: {
  /** Each guard appears in exactly one of these five — bucketed server-side. */
  returningTodayRows: Row[]
  onLeaveRows: Row[]
  overdueRows: Row[]
  /** AWOL Notice Sent guards. */
  noticeSentRows: Row[]
  disciplineRows: Row[]
  detachments: { id: string; name: string }[]
  isSuperAdmin?: boolean
  canEdit?: boolean
  canActOnAutoFiledResignation?: boolean
  /** A search / detachment filter is on: an empty group then says "No guards match these
   *  filters." — the all-clear is only for a successful, unfiltered read (#2608). */
  filtersActive?: boolean
  /** Today's PHT date (YYYY-MM-DD), server-computed. Never derive from the clock here. */
  today: string
}) {
  const [showAll, setShowAll] = useState(false)
  const quickFile = useQuickFile()
  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  // Instant client-side sort, persisted. Unsorted = the server's per-group default order.
  const { sort, onSort } = useTrackerSort('gm:sort:out-guards')
  // Cards / Table: phones always get cards (without touching the saved desktop choice) and no toggle.
  const { view, setView, isPhone } = useListView('gm:view:out-guards')
  // The phone's own sort choice (the card list has no headers): never the saved desktop sort, and not persisted.
  const [phoneSort, setPhoneSort] = useState<SortState>(null)
  // Phone only: the card checkboxes appear after "Select" (a tap on a card never selects by accident).
  const [selectMode, setSelectMode] = useState(false)
  const [cols, setCols] = useCardColumns('gm:cols:out-guards')

  const groupKey = groupFromParams(params.get('group'), params.get('missing'))
  const group = GROUPS.find((g) => g.key === groupKey)!

  // "No record on file" = status-only rows across every group that have no report waiting for review.
  const noRecordRows = useMemo(
    () => sortTrackerRows(
      [...overdueRows, ...returningTodayRows, ...noticeSentRows, ...disciplineRows, ...onLeaveRows].filter(isBulkSelectable),
      { key: 'start_date', dir: 'asc' },
    ),
    [overdueRows, returningTodayRows, noticeSentRows, disciplineRows, onLeaveRows],
  )
  const rowsByGroup: Record<GroupKey, Row[]> = {
    'needs-action': overdueRows,
    'returning-today': returningTodayRows,
    'notice-sent': noticeSentRows,
    discipline: disciplineRows,
    'on-leave': onLeaveRows,
    'no-record': noRecordRows,
  }
  const groupRows = rowsByGroup[groupKey]
  const noRecordInGroup = groupKey === 'no-record' ? 0 : groupRows.filter(isBulkSelectable).length

  function selectGroup(key: GroupKey) {
    // ?group= is read only here (never by the server page), so it is written shallow (h22).
    writeParams((p) => { p.set('group', key); p.delete('missing') }, { shallow: true })
    setShowAll(false)
  }

  // Selection state for the bulk bar. Keyed by guardId (immutable Map copy on every change).
  const [selected, setSelected] = useState<Map<string, BackfillTarget>>(new Map())

  function toggleSelect(target: BackfillTarget) {
    setSelected((prev) => {
      const next = new Map(prev)
      if (next.has(target.guardId)) next.delete(target.guardId)
      else next.set(target.guardId, target)
      return next
    })
  }
  function selectAll(targets: BackfillTarget[], select: boolean) {
    setSelected((prev) => {
      const next = new Map(prev)
      for (const t of targets) {
        if (select) next.set(t.guardId, t)
        else next.delete(t.guardId)
      }
      return next
    })
  }

  // File-missing-record dialog target(s) — set for a per-row (single target) or bulk (whole selection) action.
  const [backfillTargets, setBackfillTargets] = useState<BackfillTarget[] | null>(null)

  function openQuickFile(guard: ModalGuard, kind: 'movement' | 'request', prefillType?: string) {
    // A Deployment viewer may still file a request, but the movement form is refused server-side
    // (requireSectionEdit('deployment')) — so the modal opens pinned to requests for them, and a
    // 'movement' call (the row Actions menu forwards its kind verbatim) is a no-op rather than an unlocked form.
    if (kind === 'movement' && !canEdit) return
    quickFile.open({
      kind, audience: 'admin', scope: { mode: 'admin' }, guard, prefillType, detachments,
      ...(kind === 'request' ? { lockKind: !canEdit } : {}),
    })
  }

  function endSelecting() {
    setSelectMode(false)
    setSelected(new Map())
  }

  // Selection UI is suppressed entirely for read-only admins.
  const selectedIds = new Set(selected.keys())
  const onToggleSelect = canEdit ? toggleSelect : undefined
  const onSelectAll = canEdit ? selectAll : undefined
  const onBackfill = canEdit ? (t: BackfillTarget) => setBackfillTargets([t]) : undefined
  // Omitted when read-only: the chip renders bare and "Mark returned" disappears (same pattern as
  // GuardMovementClient's onChipClick). onQuickFile stays — "File a guard request" is open to a viewer.
  const onChipClick = canEdit ? (g: ModalGuard, t: string) => openQuickFile(g, 'movement', t) : undefined

  return (
    <>
      <GroupFilterChips
        label="Which guards"
        chips={GROUPS.map((g) => ({ key: g.key, label: g.label, count: rowsByGroup[g.key].length }))}
        selected={groupKey}
        onSelect={selectGroup}
      />
      <div className="flex items-center justify-end gap-2">
        {isPhone ? (
          canEdit && groupRows.some(isBulkSelectable) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={TAP_MD}
              onClick={() => (selectMode ? endSelecting() : setSelectMode(true))}
            >
              {selectMode ? 'Done selecting' : 'Select'}
            </Button>
          )
        ) : (
          <>
            {view === 'cards' && <CardColumnsControl value={cols} onChange={setCols} />}
            <ViewToggle view={view} onChange={setView} />
          </>
        )}
      </div>

      <div className="rounded-lg border border-gray-200 bg-white">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-gray-200 px-3.5 py-3">
          <h2 className={cn('text-[15px] font-bold', group.tone === 'orange' ? 'text-orange-800' : 'text-gray-900')}>{group.title}</h2>
          {/* The hint names the default order: it would contradict the cards once a sort is picked. */}
          {!(isPhone ? phoneSort : sort) && <span className="text-sm text-gray-600">{group.sortHint}</span>}
          {isPhone && <div className="[&_select]:min-h-[44px]"><MobileSort options={TRACKER_SORT_OPTIONS} state={phoneSort} setSort={setPhoneSort} /></div>}
          {noRecordInGroup > 0 && (
            <span className="ml-auto text-xs text-gray-600">{noRecordInGroup} have no record on file</span>
          )}
        </div>
        <TrackerSection
          key={group.key}
          title={group.title}
          storageKey={group.key}
          hideHeader
          rows={groupRows}
          // Phone cards take their own Sort choice (default order until picked): a sort saved on the desktop must not silently order them.
          sort={isPhone ? phoneSort : sort}
          onSort={onSort}
          expanded={showAll}
          onShowAll={() => setShowAll(true)}
          tone={group.tone}
          overdueActions={group.key === 'needs-action'}
          onChipClick={onChipClick}
          onQuickFile={openQuickFile}
          view={view}
          columns={cols}
          selectMode={!isPhone || selectMode}
          tab="out-guards"
          canEdit={canEdit}
          canActOnAutoFiledResignation={canActOnAutoFiledResignation}
          isSuperAdmin={isSuperAdmin}
          emptyMessage={filtersActive ? NO_MATCH : group.empty}
          selectedIds={selectedIds}
          onToggleSelect={onToggleSelect}
          onSelectAll={onSelectAll}
          onBackfill={onBackfill}
          today={today}
        />
      </div>

      {/* Bulk bar — visible when at least one status-only row is selected.
          Two actions: file the missing records, or mark the guards returned. */}
      {selected.size > 0 && (
        <MarkReturnedBar
          selected={selected}
          onClear={() => setSelected(new Map())}
          onBackfill={() => setBackfillTargets([...selected.values()])}
        />
      )}

      {/* File-missing-record dialog — per-row (one target) or bulk (selection). */}
      {backfillTargets && (
        <BackfillDialog
          targets={backfillTargets}
          onCancel={() => setBackfillTargets(null)}
          onDone={() => {
            setBackfillTargets(null)
            setSelected(new Map())
          }}
        />
      )}
    </>
  )
}
