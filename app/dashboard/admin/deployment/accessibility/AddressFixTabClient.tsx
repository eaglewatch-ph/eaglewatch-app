// app/dashboard/admin/deployment/accessibility/AddressFixTabClient.tsx
//
// The address-fix list (?tab=travel&view=addresses): four count tiles, then one section per fix category, each a Panel holding a ResponsiveTable (phone
// cards + a table with the actions pinned right) and its server pager. Same look as Travel grades: all columns show, no column picker or Cards/Table
// switch. The writes are the travel actions; the "Can't be fixed" dialog is owned here (one instance, not one per row).

'use client'

import { useCallback, useRef, useState } from 'react'
import Link from 'next/link'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import ResultSummary from '@/components/admin/queue-page/ResultSummary'
import type { SectionPayload } from '@/components/admin/queue-page/types'
import ResponsiveTable from '@/components/cards/responsive-table'
import MobileSort from '@/components/tables/MobileSortSelect'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { TAP_MD } from '@/lib/ui/tap-target'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import { useUrlParams } from '@/lib/use-url-params'
import { type AddressFixCategory } from '@/lib/accessibility/address-fix'
import type { TravelRow } from '@/lib/accessibility/travel-loader'
import { ADDRESS_SORT_OPTIONS, addressFixColumnsFor } from './address-fix-columns'
import AddressFixDismissDialog from './AddressFixDismissDialog'
import { MetricTile } from './AccessibilityMetricStrip'
import { dismissAddressFix, geocodeTravelRow, geocodeUngraded, undismissAddressFix } from './travel-actions'
import { profileHref } from './accessibility-columns'
import { FilterRow } from '@/components/admin/list/FilterRow'
import FindAllOnMapButton from '@/components/admin/list/FindAllOnMapButton'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import SectionPager from '@/components/admin/list/SectionPager'
import SectionPanel from '@/components/admin/list/SectionPanel'
import { useRowRunner } from '@/components/admin/list/use-row-runner'

// Bare path — ExportCsvButton appends the CURRENT browser query itself.
const EXPORT_PATH = '/dashboard/admin/deployment/accessibility/travel-address-export'
const PAGE_PARAMS = ['nevergeo_page', 'nocity_page', 'province_page', 'unres_page', 'dismissed_page'] as const
const FILTER_KEYS = ['q', 'detachment'] as const

export default function AddressFixTabClient(props: {
  sections: SectionPayload<TravelRow>[]
  counts: Record<AddressFixCategory, number>
  /** rooftop/range homes with both coordinates — the progress number HR grows. */
  routableToday: number
  canEdit: boolean
  /** The viewer may open HR profiles: name links and the profile "Copy link" show only then. */
  canViewEmployees: boolean
  q: string
  activeDetachment: string | null
  /** Detachment name resolved SERVER-SIDE from the full filtered row set —
   *  not from a paged slice, which can miss it when every matching guard
   *  sits past page 1. Null when the filter matches zero travel rows. */
  activeDetachmentName: string | null
  grandTotal: number
  sortRaw: string | null
}) {
  const { sections, counts, routableToday, canEdit, canViewEmployees, q, activeDetachment, activeDetachmentName, grandTotal, sortRaw } = props
  const sort: SortState = parseSort(sortRaw)
  // Writes go through useUrlParams (useSearchParams lags a pending navigation) and restart every section at page 1.
  const { writeParams, hrefWith } = useUrlParams()
  const { busy, run } = useRowRunner('address-fix:action')
  const searchReset = useRef<(() => void) | null>(null)
  // Row targeted by the "Can't be fixed" dialog — held here (not per-row state) so exactly one dialog instance is ever mounted.
  const [dismissTarget, setDismissTarget] = useState<TravelRow | null>(null)

  const write = useCallback((edit: (sp: URLSearchParams) => void) => {
    writeParams((sp) => { edit(sp); for (const k of PAGE_PARAMS) sp.delete(k) }, { push: true })
  }, [writeParams])
  const setParam = useCallback((key: string, value: string | null) => write((sp) => { if (value) sp.set(key, value); else sp.delete(key) }), [write])
  const onSort = useCallback((key: string) => {
    const dir = sort?.key !== key ? 'asc' : sort.dir === 'asc' ? 'desc' : null
    write((sp) => { if (dir) sp.set('sort', `${key}:${dir}`); else sp.delete('sort') })
  }, [sort, write])
  const onSortPick = useCallback((next: SortState) => {
    write((sp) => { if (next) sp.set('sort', `${next.key}:${next.dir}`); else sp.delete('sort') })
  }, [write])
  const clearParams = useCallback((keys: readonly string[]) => write((sp) => { for (const k of keys) sp.delete(k) }), [write])

  // --- row actions. The main action of a row: a dismissed one → Undo; never looked up → Find on map; any other → Edit address (HR fixes the fields).
  // The rest go in the "Action ···" menu. Nothing here asks first except "Can't be fixed…", which takes a note.
  const rowBusy = (r: TravelRow) => Boolean(busy[r.id] || busy.bulk)
  const who = (r: TravelRow) => r.guardName ?? r.guardCode ?? 'guard'
  const editHref = (r: TravelRow) => `/dashboard/admin/human-resources/employees/${r.id}/edit`
  const find = (r: TravelRow) => void run(r.id, 'find', () => geocodeTravelRow(r.id))
  const mainKind = (r: TravelRow) => (r.addressFixCategory === 'dismissed' ? 'undo' : r.addressFixCategory === 'never_geocoded' ? 'find' : 'edit')
  const mainAction = (r: TravelRow) => {
    const kind = mainKind(r)
    if (kind === 'edit') {
      return (
        <Button asChild className={TAP_MD}>
          {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
          <Link href={editHref(r)} aria-label={`Edit address of ${who(r)}`}>Edit address</Link>
        </Button>
      )
    }
    const go = kind === 'undo' ? () => void run(r.id, 'undo', () => undismissAddressFix(r.id)) : () => find(r)
    const label = kind === 'undo' ? 'Undo' : 'Find on map'
    return (
      <Button type="button" aria-label={`${label} for ${who(r)}`} disabled={rowBusy(r)} onClick={go} className={TAP_MD}>
        {busy[r.id] === kind ? (kind === 'undo' ? 'Undoing…' : 'Finding…') : label}
      </Button>
    )
  }
  const menu = (r: TravelRow) => {
    const kind = mainKind(r)
    const items: RowMenuItem[] = []
    if (kind !== 'edit') items.push({ key: 'edit', label: 'Edit address', href: editHref(r) })
    if (kind === 'undo') {
      // nothing else on a dismissed row: Undo is its action
    } else {
      if (kind !== 'find') items.push({ key: 'find', label: 'Find on map', onSelect: () => find(r) })
      items.push({ key: 'dismiss', label: "Can't be fixed…", onSelect: () => setDismissTarget(r) })
    }
    if (canViewEmployees) items.push({ key: 'copy', label: 'Copy link', onSelect: () => { void import('@/components/CopyLinkButton').then((m) => m.copyAppLink(profileHref(r.id), 'Profile link')) } })
    return <RowMenu who={who(r)} items={items} disabled={rowBusy(r)} />
  }

  const hrCount = counts.no_city + counts.province_as_city + counts.unresolvable
  const activeFilters = [
    ...(activeDetachment ? [{
      key: 'detachment', label: `Detachment: ${activeDetachmentName ?? 'selected'}`,
      clearHref: hrefWith((sp) => { sp.delete('detachment') }), onClear: () => clearParams(['detachment']),
    }] : []),
    ...(q ? [{ key: 'q', label: `Search: ${q}`, clearHref: hrefWith((sp) => { sp.delete('q') }), onClear: () => clearParams(['q']) }] : []),
  ]
  const columns = addressFixColumnsFor({ sort, onSort, canViewEmployees, actions: canEdit ? { main: mainAction, menu } : undefined })

  return (
    <>
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <MetricTile label="Blocked from routing" value={grandTotal} hint="homes on this list" />
          <MetricTile label="Not looked up yet" value={counts.never_geocoded} hint="no HR work: find on map" />
          <MetricTile label="Need HR" value={hrCount} hint="no city · province · address can't be found" />
          <MetricTile label="Routable today" value={routableToday} tone="success" hint="exactly placed homes; grows as fixes land" />
        </div>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <FilterRow
            searchValue={q}
            searchPlaceholder="Search guard, code, detachment or city…"
            onSearchCommit={(v) => setParam('q', v.trim() || null)}
            searchResetRef={searchReset}
            detachmentId={activeDetachment}
            onDetachmentCommit={(id) => setParam('detachment', id)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" className={TAP_MD}>
              {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
              <Link href="?tab=travel">← Travel grades</Link>
            </Button>
            {canEdit && (
              <FindAllOnMapButton
                label={`Find all missing homes on map (${counts.never_geocoded} left)`}
                busy={Boolean(busy.bulk)}
                disabled={counts.never_geocoded === 0}
                onConfirm={() => void run('bulk', 'bulk', () => geocodeUngraded())}
              />
            )}
            <ExportCsvButton exportPath={EXPORT_PATH} />
          </div>
        </div>
        <div className="[&_select]:min-h-[44px]"><MobileSort options={ADDRESS_SORT_OPTIONS} state={sort} setSort={onSortPick} /></div>
        <ResultSummary
          sectionTotals={sections.map((s) => s.totalRows)}
          activeFilters={activeFilters}
          clearAllHref={hrefWith((sp) => { for (const k of FILTER_KEYS) sp.delete(k) })}
          onClearAll={() => clearParams(FILTER_KEYS)}
          onBeforeClear={(key) => { if (key === 'q' || key === 'all') searchReset.current?.() }}
          noun="guard"
          grandTotal={grandTotal}
        />
        {sections.map((s) => (
          <SectionPanel key={s.taxonomy.id} title={s.taxonomy.label} count={s.totalRows} definition={s.taxonomy.definition}>
            <ResponsiveTable
              columns={columns}
              rows={s.rows}
              rowKey={(r) => r.id}
              cardVariant="list"
              rowPadClass="py-3"
              tableMinWidth="1400px"
              emptyState={activeFilters.length > 0
                ? <EmptyState kind="no-match" message="No guards match these filters." onClearFilters={() => { searchReset.current?.(); clearParams(FILTER_KEYS) }} />
                : <EmptyState kind="nothing-yet" message={s.taxonomy.emptyBody ?? 'Nobody in this section.'} />}
            />
            <SectionPager page={s.page} perPage={s.perPage} totalRows={s.totalRows} prevHref={s.prevHref} nextHref={s.nextHref} />
          </SectionPanel>
        ))}
      </div>
      <AddressFixDismissDialog
        open={dismissTarget !== null}
        onOpenChange={(v) => { if (!v) setDismissTarget(null) }}
        guardName={dismissTarget?.guardName ?? null}
        guardCode={dismissTarget?.guardCode ?? null}
        pending={Boolean(dismissTarget && busy[dismissTarget.id])}
        onConfirm={(note) => {
          if (!dismissTarget) return
          void run(dismissTarget.id, 'dismiss', () => dismissAddressFix(dismissTarget.id, note))
          setDismissTarget(null)
        }}
      />
    </>
  )
}
