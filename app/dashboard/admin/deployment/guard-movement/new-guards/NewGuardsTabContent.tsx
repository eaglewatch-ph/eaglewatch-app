'use client'

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import TrackerSection from '../tracker/TrackerSection'
import GroupFilterChips from '@/components/movements/GroupFilterChips'
import { useTrackerSort } from '../tracker/useTrackerSort'
import { TRACKER_SORT_OPTIONS } from '../tracker/sort'
import MobileSort from '@/components/tables/MobileSortSelect'
import type { SortState } from '@/lib/movements/sort-state'
import type { Row } from '../GuardMovementSection'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import ViewToggle from '@/components/ui/ViewToggle'
import { useListView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'
import { useUrlParams } from '@/lib/use-url-params'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { useQuickFile } from '@/components/quick-file/use-quick-file'

type StageKey = 'new-guard' | 'for-interview' | 'for-ojt'

const STAGES: ReadonlyArray<{ key: StageKey; label: string; tone: 'green' | 'amber' }> = [
  { key: 'new-guard',     label: 'New Guard',     tone: 'green' },
  { key: 'for-interview', label: 'For Interview', tone: 'amber' },
  { key: 'for-ojt',       label: 'For OJT',       tone: 'green' },
]
const STAGE_KEYS = new Set<string>(STAGES.map((s) => s.key))

export default function NewGuardsTabContent({
  newGuardRows,
  forInterviewRows,
  forOjtRows,
  detachments,
  isSuperAdmin = false,
  canEdit = true,
  canActOnAutoFiledResignation = false,
  today,
}: {
  newGuardRows: Row[]
  forInterviewRows: Row[]
  forOjtRows: Row[]
  detachments: { id: string; name: string }[]
  isSuperAdmin?: boolean
  canEdit?: boolean
  canActOnAutoFiledResignation?: boolean
  /** Today's PHT date (YYYY-MM-DD), server-computed via todayPHT() — forwarded
   *  to every TrackerSection's "Out since Nd" day count. Never derive from
   *  Date.now()/todayPHT() here, or the server HTML and the device clock can
   *  disagree and fail hydration. */
  today: string
}) {
  const [showAll, setShowAll] = useState(false)
  const quickFile = useQuickFile()
  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  // Instant client-side sort, shared across the stages + persisted.
  const { sort, onSort } = useTrackerSort('gm:sort:new-guards')
  // Cards / Table: phones always get cards (without touching the saved desktop choice) and no toggle.
  const { view, setView, isPhone } = useListView('gm:view:new-guards')
  // The phone's own sort choice (the card list has no headers): never the saved desktop sort, and not persisted.
  const [phoneSort, setPhoneSort] = useState<SortState>(null)
  const [cols, setCols] = useCardColumns('gm:cols:new-guards')

  // The selected stage is ?stage= on every render (read only here, never by the server page, so written shallow — h22),
  // so a same-page navigation that drops or changes it moves the list with it.
  const stageParam = params.get('stage')
  const stage: StageKey = stageParam && STAGE_KEYS.has(stageParam) ? (stageParam as StageKey) : 'new-guard'
  const rowsByStage: Record<StageKey, Row[]> = {
    'new-guard': newGuardRows,
    'for-interview': forInterviewRows,
    'for-ojt': forOjtRows,
  }
  const current = STAGES.find((s) => s.key === stage)!

  function selectStage(key: StageKey) {
    setShowAll(false)
    writeParams((p) => { p.set('stage', key) }, { shallow: true })
  }

  function openModal(guard: ModalGuard, type: string) {
    quickFile.open({
      kind: 'movement',
      audience: 'admin',
      scope: { mode: 'admin' },
      guard,
      prefillType: type,
      detachments,
    })
  }

  return (
    <>
      <GroupFilterChips
        label="Onboarding stage"
        chips={STAGES.map((s) => ({ key: s.key, label: s.label, count: rowsByStage[s.key].length }))}
        selected={stage}
        onSelect={selectStage}
      />
      {!isPhone && (
        <div className="flex items-center justify-end gap-2">
          {view === 'cards' && <CardColumnsControl value={cols} onChange={setCols} />}
          <ViewToggle view={view} onChange={setView} />
        </div>
      )}

      {isPhone && <div className="[&_select]:min-h-[44px]"><MobileSort options={TRACKER_SORT_OPTIONS} state={phoneSort} setSort={setPhoneSort} /></div>}

      <TrackerSection
        key={current.key}
        title={current.label}
        storageKey={`new-guards:${current.key}`}
        hideHeader
        rows={rowsByStage[current.key]}
        // Phone cards take their own Sort choice: a sort saved on the desktop must not silently order them.
        sort={isPhone ? phoneSort : sort}
        onSort={onSort}
        expanded={showAll}
        onShowAll={() => setShowAll(true)}
        tone={current.tone}
        onChipClick={canEdit ? openModal : undefined}
        view={view}
        columns={cols}
        tab="new-guards"
        canEdit={canEdit}
        canActOnAutoFiledResignation={canActOnAutoFiledResignation}
        isSuperAdmin={isSuperAdmin}
        today={today}
      />
    </>
  )
}
