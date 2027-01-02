'use client'

// The Sound-off board of one client: number tiles that filter, search, then each store's shifts as cards or as a table.
import { useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { ChevronDown, ChevronLeft, ChevronRight, Copy } from 'lucide-react'
import { toast } from 'sonner'
import GuardBox from '@/components/reports/dmc/GuardBox'
import type { SoundoffSummary } from '@/components/reports/dmc/SoundoffCellCard'
import { ReusedPhotoIdsProvider } from '@/components/reports/dmc/ReusedPhotoBadge'
import { DmcNewSoundoffsBanner } from '@/components/reports/dmc/DmcNewSoundoffsBanner'
import EditShiftTimesModal from '@/components/reports/EditShiftTimesModal'
import PullToRefresh from '@/components/admin/queue-page/PullToRefresh'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LayoutSwitch } from '@/components/ui/layout-switch'
import { PageHeading } from '@/components/ui/page-heading'
import { StatusChip } from '@/components/ui/status-chip'
import { usePageLayout } from '@/lib/ui/use-page-layout'
import type { PageLayout } from '@/lib/ui/page-layout'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { addDaysPHT, formatPhtTimeMs } from '@/lib/datetime/pht'
import BoardClock from '../BoardClock'
import SoundoffScopeToggle from '../SoundoffScopeToggle'
import UnmatchedSoundoffsNotice from '../UnmatchedSoundoffsNotice'
import { countCoverage, type Viewing } from '../shift-coverage'
import type { BoardExtras } from '../soundoff-board-types'
import type { HiddenActiveStore, SAGroup, SASection, SoundoffSnapshot, UnmatchedSoundoff } from '../soundoff-page-data'
import {
  SHIFT_NAME, boardEntries, copyListText, dutyKey, filterStores, hasNightShift, matchesSearch, needActionText, parseFilter,
  showsLastNight, splitNowEarlier, storeShifts, uirLines, type BoardClient, type BoardFilter, type ListedStore, type ShiftKey,
} from './board-logic'
import { BoardTiles, boardTiles } from './BoardTiles'
import { DayOffPanel } from './DayOffPanel'
import { FileForGuardDialog } from './FileForGuardDialog'
import { StoreCards, type StoreRows } from './StoreCard'
import { StoreTable } from './StoreTable'
import type { BoardContext, BoxRequest } from './context'

export type SoundoffBoardProps = {
  client: BoardClient
  saSections: SASection[]
  saGroups: SAGroup[]
  dayOffTotal: number
  /** The viewed date written out, and as YYYY-MM-DD. */
  today: string
  dateValue: string
  viewing: Viewing
  nowMs: number
  nextChangeAt: number | null
  extras: BoardExtras
  initialLayout: PageLayout
  /** Admin tier or supervisor: store names are links. */
  isAdmin: boolean
  userIsAdminTier: boolean
  isSA: boolean
  /** False = an admin-tier user whose classification denies the guard-report writes. */
  canEditGuardReports: boolean
  /** Narrows an admin-tier user whose classification denies Master Lists writes; true for everyone else. */
  canEditMasterLists: boolean
  userId: string
  /** The viewer's own sites (never coverage): where they may file and edit a sound-off. */
  saDetachmentIds: string[]
  ownEmployeeIds: string[]
  /** Sites whose shift hours this viewer may save; null = the admin tier (every site). */
  hoursEditableIds: string[] | null
  canEditGroups: boolean
  unmatchedSoundoffs: UnmatchedSoundoff[]
  hiddenActiveNoIdof: HiddenActiveStore[]
  scopeToggle?: { isHead: boolean; mine: boolean }
  reusedPhotoIds?: Promise<string[]>
}

const CLIENT = {
  mcdonalds: { title: 'McDo Sound-off', all: "All McDonald's" },
  'planet-sports': { title: 'Planet Sports Sound-off', all: 'All Planet Sports' },
} as const

const summary = (s: NonNullable<SoundoffSnapshot> | undefined): SoundoffSummary | null => {
  if (!s) return null
  const { time, guardName: _name, guardId: _guard, byStaff: _staff, ...rest } = s
  return { ...rest, submittedAt: time, photoLostAt: s.photoLostAt ?? null, photoLostReason: s.photoLostReason ?? null }
}

/** One SA's line: the name opens and closes its stores. With several SAs it also carries its own counts. */
function SaLine({ name, stores, open, several, viewing, needing, onToggle }: {
  name: string; stores: ListedStore[]; open: boolean; several: boolean; viewing: Viewing; needing: number; onToggle: () => void
}) {
  const c = countCoverage(stores.map((s) => s.store), viewing)
  const counts = [[c.fullCount, 'full'], [c.partialCount, 'partial'], [c.noneCount, 'no guard']]
    .filter(([n]) => n).map(([n, word]) => `${n} ${word}`).join(', ')
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <button type="button" aria-expanded={open} onClick={onToggle}
      className={`flex w-full flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2 text-left hover:bg-muted ${TAP_MD}`}>
      <Chevron className="size-4 text-muted-foreground" aria-hidden="true" />
      <span className="text-sm font-bold">{name}</span>
      <span className="text-xs text-muted-foreground">{stores.length} store{stores.length === 1 ? '' : 's'}</span>
      {several && (
        <span className="ml-auto flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {counts}
          {needing > 0
            ? <StatusChip tone="warning" icon="attention" className="bg-todo-bg text-todo-fg">{needing} {needing === 1 ? 'needs' : 'need'} action</StatusChip>
            : <StatusChip tone="success">No action needed</StatusChip>}
        </span>
      )}
    </button>
  )
}

export default function SoundoffBoard(props: SoundoffBoardProps) {
  const {
    client, saSections, saGroups, dayOffTotal, today, dateValue, viewing, nowMs, nextChangeAt, extras, userIsAdminTier,
    canEditMasterLists, userId, saDetachmentIds, ownEmployeeIds, hoursEditableIds,
  } = props
  const [layout, setLayout] = usePageLayout(props.initialLayout)
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()
  const safeRefresh = useSafeRefresh()
  const [, startTransition] = useTransition()
  const [search, setSearch] = useState('')
  const [saFilter, setSaFilter] = useState('')
  // The SA lines the person flipped away from the default: open with one SA, closed with several.
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set())
  const [box, setBox] = useState<BoxRequest | null>(null)
  const [hoursOf, setHoursOf] = useState<{ id: string; shift: 'ds' | 'ns' } | null>(null)
  const [filing, setFiling] = useState<{ storeId: string; shiftKey: ShiftKey } | null>(null)
  const [firstNowMs] = useState(nowMs)

  const showUir = client === 'mcdonalds'
  const asked = parseFilter(searchParams?.get('show'))
  const filter: BoardFilter = asked === 'uir' && !showUir ? 'all' : asked
  const setFilter = (next: BoardFilter) => writeParams((params) => {
    if (next === 'all') params.delete('show')
    else params.set('show', next)
  }, { shallow: true })
  const setDate = (date: string | null) => writeParams((params) => {
    if (date) params.set('date', date)
    else params.delete('date')
  }, { push: true })

  const all = boardEntries(saSections)
  // Worked out over every store, so a guard is marked once whatever is filtered.
  const uir = uirLines(all, extras.uirMarks)
  const night = hasNightShift(all)
  const searched = all.filter((e) => (!saFilter || e.saKey === saFilter) && matchesSearch(e.store, search))
  const count = (f: BoardFilter) => filterStores(searched, f, viewing, uir).length
  const counts = { all: count('all'), needs: count('needs'), full: count('full'), partial: count('partial'), none: count('none'), due: count('due'), uir: count('uir') }
  const listed = filterStores(searched, filter, viewing, uir)
  const filtered = filter !== 'all'
  const several = saSections.length > 1
  const searching = search.trim() !== ''
  const isOpen = (saKey: string) => searching || several === flipped.has(saKey)
  const saKeys = [...new Set(listed.map((e) => e.saKey))]
  const allOpen = saKeys.length > 0 && saKeys.every(isOpen)
  const flip = (keys: string[]) => setFlipped((prev) => {
    const next = new Set(prev)
    for (const key of keys) {
      if (next.has(key)) next.delete(key)
      else next.add(key)
    }
    return next
  })
  const idle = viewing === 'today' ? countCoverage(listed.map((e) => e.store), viewing).idleCount : 0
  const columns: ShiftKey[] = [
    ...(all.some((e) => showsLastNight(e.store.lastNight)) ? ['LAST' as const] : []),
    'DS',
    ...(night ? ['NS' as const] : []),
  ]
  const clear = () => { setSearch(''); setSaFilter(''); setFilter('all') }

  const storeById = (id: string) => all.find((e) => e.store.id === id)?.store
  const shiftDate = (key: ShiftKey) => (key === 'LAST' ? addDaysPHT(dateValue, -1) : dateValue)
  // The call list first (it puts who last worked this shift on top), then the store's other assigned guards, each once.
  const assigned = (storeId: string, key: ShiftKey) => {
    const all = [...(extras.callGuards[`${storeId}:${key}`] ?? []), ...(extras.assignedGuards?.[storeId] ?? [])]
    return all.filter((g, i) => all.findIndex((o) => o.guardId === g.guardId) === i)
  }

  const ctx: BoardContext = {
    client, viewing, dateValue, layout, extras, uir,
    canSeeUir: props.isSA || userIsAdminTier,
    canFile: (storeId, shiftKey, guardId) => (userIsAdminTier
      ? props.canEditGuardReports
      : saDetachmentIds.includes(storeId) && !!extras.openToFile?.[shiftKey === 'LAST' ? 'lastNight' : 'day'].includes(storeId))
      && !(guardId && ownEmployeeIds.includes(guardId)),
    // The hours button follows the save action's own rule; a supervisor has none.
    canEditHours: (storeId) => (hoursEditableIds === null || hoursEditableIds.includes(storeId)) && canEditMasterLists,
    isAdmin: props.isAdmin,
    canEditGroups: props.canEditGroups,
    openBox: setBox,
    editHours: (store, shift) => setHoursOf({ id: store.id, shift }),
    fileForGuard: (store, shiftKey) => setFiling({ storeId: store.id, shiftKey }),
  }

  const list = (rows: StoreRows[]) => layout === 'phone'
    ? <StoreCards rows={rows} night={night} filtered={filtered} ctx={ctx} />
    : <StoreTable rows={rows} columns={columns} filtered={filtered} ctx={ctx} />

  const revalidatePath = `/dashboard/reports/securityassistant/${client}/soundoff${dateValue ? `?date=${dateValue}` : ''}`

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(copyListText(listed))
      toast.success(`Copied ${listed.length} ${listed.length === 1 ? 'store' : 'stores'}.`)
    } catch {
      toast.error("Couldn't copy on this device. Select the list and copy it by hand.")
    }
  }

  // A day-off name in the panel opens the same box, when its store is on the board.
  const dayOffOpener = (guard: SAGroup['guards'][number]) => {
    const store = guard.detachmentId ? storeById(guard.detachmentId) : undefined
    const { guardId, guardName: name, dayOffId } = guard
    return store && guardId ? () => setBox({ store, shiftKey: 'DS', guard: { id: guardId, name }, dayOffId, side: 'start' }) : null
  }

  function renderBox(request: BoxRequest) {
    const { store, shiftKey, duty, guard, side } = request
    const starts = { DS: store.dsStartList, NS: store.nsStartList, LAST: store.lnStartList }[shiftKey]
    const ends = { DS: store.dsEndList, NS: store.nsEndList, LAST: store.lnEndList }[shiftKey]
    // A staff End matched to no Start opens on its own.
    const orphanEnd = side === 'end' && duty && !duty.endId ? duty.unmatchedStaffEndId : null
    const start = duty && !orphanEnd ? starts.find((s) => s.id === duty.startId) : undefined
    const end = duty ? ends.find((s) => s.id === (orphanEnd ?? duty.endId)) : undefined
    const range = shiftKey === 'DS' ? store.dsTimeRange : shiftKey === 'NS' ? store.nsTimeRange : store.nsHrsLabel
    // The card files on this date, and the night before has its own payroll period.
    const workDate = duty?.workDate ?? shiftDate(shiftKey)
    const mark = duty ? extras.uirMarks[dutyKey(duty)] ?? null : null
    // The chip's verdict for this guard's day (one of his duty lines carries it): the box's UIR tab must not say otherwise.
    const uirShort = !!mark && [...uir.values()].some((l) => l.short && l.guardId === guard.id && l.mark.date === mark.date)
    const phone = storeShifts(store).flatMap(({ key }) => extras.callGuards[`${store.id}:${key}`] ?? []).find((g) => g.guardId === guard.id)?.phone ?? null
    return (
      <ReusedPhotoIdsProvider ids={props.reusedPhotoIds}>
        <GuardBox
          target={{
            guardId: guard.id,
            guardName: guard.name,
            detachmentId: store.id,
            detachmentName: store.name,
            workDate,
            flagType: null,
            startSoundoff: summary(start),
            endSoundoff: summary(end),
            dayOffSoundoff: summary(store.dayOffList.find((s) => s.id === request.dayOffId)),
          }}
          storeId={store.id}
          storeName={store.name}
          shiftLabel={`${SHIFT_NAME[shiftKey]}${range && range !== '—' ? ` · ${range}` : ''}`}
          uir={mark}
          uirShort={uirShort}
          client={client}
          canSeeUir={ctx.canSeeUir}
          phone={phone}
          initialTab={request.tab ?? 'duty'}
          dutySide={side}
          layout={layout}
          revalidatePath={revalidatePath}
          // Any box on an open duty names its Start, so its Create End cannot close another one.
          closesStartId={request.closesStartId ?? (start && !end ? start.id : undefined)}
          formShift={shiftKey === 'DS' ? 'DS' : 'NS'}
          // The card must be told who is looking: without it every button shows and the server refuses.
          viewer={{ userId, isAdmin: userIsAdminTier, saDetachmentIds, ownEmployeeIds }}
          canFile={ctx.canFile(store.id, workDate < dateValue ? 'LAST' : 'DS', guard.id)}
          onClose={(refresh) => { setBox(null); if (refresh) void safeRefresh({ startTransition }) }}
        />
      </ReusedPhotoIdsProvider>
    )
  }

  const editing = hoursOf ? storeById(hoursOf.id) : undefined
  const filingAt = filing ? storeById(filing.storeId) : undefined
  const { now, earlier } = splitNowEarlier(listed)
  const flat = (stores: ListedStore[]): StoreRows[] => [{ key: 'flat', stores }]

  return (
    <PullToRefresh onRefresh={async () => { await safeRefresh() }}>
      <div className="min-h-dvh space-y-4 px-4 py-4">
        <BoardClock nowMs={nowMs} nextChangeAt={nextChangeAt} />
        {/* Today only (it holds last night too), and only the stores on the page. */}
        {viewing === 'today' && (
          <DmcNewSoundoffsBanner detachmentIds={all.map((e) => e.store.id)} channelKey={`/dashboard/reports/securityassistant/${client}/soundoff`} />
        )}
        <PageHeading
          title={CLIENT[client].title}
          caption={viewing === 'today' ? `${today}. As of ${formatPhtTimeMs(nowMs).replace(/^0/, '')}` : today}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="icon" className={TAP_MD} aria-label="Day before" onClick={() => setDate(addDaysPHT(dateValue, -1))}>
            <ChevronLeft aria-hidden="true" />
          </Button>
          <input type="date" aria-label="Date" value={dateValue} onChange={(e) => setDate(e.target.value || null)}
            className={`min-w-0 rounded-lg border border-input bg-card px-3 py-1.5 text-base md:text-sm ${TAP_MD}`} />
          <Button type="button" variant="outline" size="icon" className={TAP_MD} aria-label="Day after" onClick={() => setDate(addDaysPHT(dateValue, 1))}>
            <ChevronRight aria-hidden="true" />
          </Button>
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => setDate(null)}>Today</Button>
          {props.scopeToggle?.isHead && <SoundoffScopeToggle isHead mine={props.scopeToggle.mine} allLabel={CLIENT[client].all} />}
        </div>

        <BoardTiles
          tiles={boardTiles(counts, viewing, showUir, searched.some((e) => e.store.dsShift.status === 'due'))}
          active={filter}
          onSelect={setFilter}
        />
        <p role="status" className="sr-only">{nowMs === firstNowMs ? '' : needActionText(counts.needs)}</p>
        {idle > 0 && (
          <p className="text-xs text-muted-foreground">{idle === 1 ? '1 store has' : `${idle} stores have`} no shift running now</p>
        )}

        <UnmatchedSoundoffsNotice unmatched={props.unmatchedSoundoffs} hiddenActiveNoIdof={props.hiddenActiveNoIdof} canOpenDetachments={props.isAdmin} />

        <input type="search" aria-label="Search store or guard" placeholder="Search store or guard" enterKeyHint="search"
          value={search} onChange={(e) => setSearch(e.target.value)}
          className={`w-full rounded-lg border border-input bg-card px-3 py-2 text-base md:w-72 md:text-sm ${TAP_MD}`} />
        <div className="flex flex-wrap items-center gap-2">
          {several && (
            <select aria-label="Security Assistant" value={saFilter} onChange={(e) => setSaFilter(e.target.value)}
              className={`rounded-lg border border-input bg-card px-3 text-base md:text-sm ${TAP_SELECT_MD}`}>
              <option value="">All SAs</option>
              {saSections.map((s) => <option key={s.saKey} value={s.saKey}>{s.saName}</option>)}
            </select>
          )}
          {!filtered && (
            <Button type="button" variant="outline" className={TAP_MD} onClick={() => flip(saKeys.filter((k) => isOpen(k) === allOpen))}>
              {allOpen ? 'Collapse all' : 'Expand all'}
            </Button>
          )}
          <div className="md:ml-auto"><LayoutSwitch value={layout} onChange={setLayout} /></div>
        </div>

        {filtered && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>Showing <strong>{listed.length} of {searched.length}</strong> stores</span>
            <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setFilter('all')}>Show all</Button>
            {filter === 'needs' && listed.length > 0 && (
              <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => void copy()}>
                <Copy aria-hidden="true" />Copy list
              </Button>
            )}
          </div>
        )}

        {listed.length === 0 ? (
          searching ? <EmptyState kind="no-match" message={`No store or guard matches "${search.trim()}".`} onClearFilters={clear} />
            : filter === 'needs' && all.length > 0 ? (
              <EmptyState kind="nothing-yet" message="Nothing needs action right now."
                action={<Button type="button" variant="outline" className={TAP_MD} onClick={() => setFilter('all')}>Show all {searched.length} stores</Button>} />
            ) : filtered || saFilter ? <EmptyState kind="no-match" message="No stores here." onClearFilters={clear} />
              : <EmptyState kind="nothing-yet" message="No stores to show." />
        ) : filtered ? (
          viewing === 'today' ? (
            [['Now', now] as const, ['Earlier', earlier] as const].filter(([, stores]) => stores.length > 0).map(([title, stores]) => (
              <section key={title} className="space-y-2">
                <h2 className="text-sm font-bold">{title} <span className="font-normal text-muted-foreground">{stores.length} store{stores.length === 1 ? '' : 's'}</span></h2>
                {list(flat(stores))}
              </section>
            ))
          ) : list(flat(listed))
        ) : (
          saSections.filter((sa) => saKeys.includes(sa.saKey)).map((sa) => {
            const stores = listed.filter((e) => e.saKey === sa.saKey)
            const rows: StoreRows[] = sa.groups.map(({ group, detachments }) => ({
              reliever: extras.relievers?.[detachments[0]?.id],
              key: group ? `grp-${group.storeGroup}` : 'grp-ungrouped',
              group,
              stores: stores.filter((e) => (e.group?.storeGroup ?? null) === (group?.storeGroup ?? null)),
            })).filter((r) => r.stores.length > 0)
            return (
              <section key={sa.saKey} className="space-y-2">
                <SaLine name={sa.saName} stores={stores} open={isOpen(sa.saKey)} several={several} viewing={viewing}
                  needing={filterStores(stores, 'needs', viewing, uir).length} onToggle={() => flip([sa.saKey])} />
                {isOpen(sa.saKey) && list(rows)}
              </section>
            )
          })
        )}

        {dayOffTotal > 0 && <DayOffPanel groups={saGroups} date={today} layout={layout} opener={dayOffOpener} />}

        {box && renderBox(box)}
        {filing && filingAt && (
          <FileForGuardDialog
            storeName={filingAt.name}
            assigned={assigned(filing.storeId, filing.shiftKey)}
            onClose={() => setFiling(null)}
            onPick={(guard) => {
              // A guard who already has a Start here opens on it: a blank box would invite a second one (#821).
              const started = storeShifts(filingAt).find((s) => s.key === filing.shiftKey)?.view.duties
                .filter((d) => d.guardId === guard.id && d.startId) ?? []
              setFiling(null)
              setBox({ store: filingAt, shiftKey: filing.shiftKey, guard, duty: started.find((d) => !d.endId) ?? started[0], side: 'start' })
            }}
          />
        )}
        {hoursOf && editing && (
          <EditShiftTimesModal
            detachmentId={editing.id}
            detachmentName={editing.name}
            shift={hoursOf.shift}
            currentStart={hoursOf.shift === 'ds' ? editing.dsStart : editing.nsStart}
            currentEnd={hoursOf.shift === 'ds' ? editing.dsEnd : editing.nsEnd}
            orderHours={(hoursOf.shift === 'ds' ? editing.dsOrderRates : editing.nsOrderRates).length === 1
              ? (hoursOf.shift === 'ds' ? editing.dsOrderRates : editing.nsOrderRates)[0] : null}
            layout={layout}
            viewerIsAdmin={userIsAdminTier}
            userId={userId}
            onClose={() => setHoursOf(null)}
          />
        )}
      </div>
    </PullToRefresh>
  )
}
