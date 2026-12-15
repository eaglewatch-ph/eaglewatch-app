import { TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { PageHeading } from '@/components/ui/page-heading'
import { LinkTabs } from '@/components/ui/link-tabs'
import { Alert, AlertDescription } from '@/components/ui/alert'
import type { SectionPayload } from '@/components/admin/queue-page/types'
import {
  ACCESSIBILITY_TABS, ADDRESS_FIX_PAGE_SIZE, ADDRESS_FIX_TAXONOMY,
  normalizeAccessibilityTab, normalizeFlagsView, normalizeOverdueView, normalizeTravelView,
  SUBMISSIONS_PAGE_SIZE, SUBMISSIONS_TAXONOMY, TRAVEL_PAGE_SIZE, TRAVEL_TAXONOMY,
} from '@/lib/accessibility/config'
import {
  attachLastSignIns, loadAccessibilityMetrics, loadComplianceTrend, loadOverdueRows, loadSubmissionsSection,
  type OverdueRow, type SubmissionRow,
} from '@/lib/accessibility/loader'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import { sortOverdueRows } from '@/lib/accessibility/overdue-sort'
import { filterOverdueRowsByQuery } from '@/lib/accessibility/overdue-search'
import { buildOverdueSections } from '@/lib/accessibility/overdue-sections'
import { loadChainSaGroups } from '@/lib/doc201/sa-grouping-server'
import { resolveSubmissionScope, saGroupOptions, normalizeCheckFilter } from '@/lib/accessibility/submission-filters'
import AddressFlagsView from '@/components/accessibility/address-flags/AddressFlagsView'
import { createClient } from '@/lib/supabase/server'
import { loadChaseGuards, filterChaseByDetachments, resolveChaseDetachment } from '@/lib/accessibility/chase-loader'
import { filterOverdueRowsToGuards, splitOverdueForChase } from '@/lib/accessibility/chase'
import { loadTravelRows, type TravelRow } from '@/lib/accessibility/travel-loader'
import { loadTravelTrend } from '@/lib/accessibility/travel-trend'
import { complianceRate } from '@/lib/accessibility/compliance'
import { loadAtSiteSince } from '@/lib/accessibility/tenure'
import { createAdminClient } from '@/lib/supabase/admin'
import { type AddressFixCategory } from '@/lib/accessibility/address-fix'
import AccessibilityMetricStrip from './AccessibilityMetricStrip'
import OverdueTabClient from './OverdueTabClient'
import ChaseByDetachmentView from './ChaseByDetachmentView'
import SubmissionsTabClient from './SubmissionsTabClient'
import TravelTabClient from './TravelTabClient'
import AddressFixTabClient from './AddressFixTabClient'
import FormTabClient from './FormTabClient'
import { loadAccessibilityFormSettings } from '@/lib/accessibility/form-settings-server'
import { loadGuardCityOptions } from '@/app/(auth)/accessibility/new/load-cities'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Accessibility' }


export default async function AdminAccessibilityPage({
  searchParams,
}: {
  searchParams?: Promise<{
    tab?: string; q?: string; from?: string; to?: string
    changed_page?: string; no_changes_page?: string
    never_page?: string; overdue_page?: string; noacct_page?: string; unlinked_page?: string
    grade?: string; detachment?: string; sagroup?: string; empStatus?: string; sort?: string
    flagged_page?: string; graded_page?: string; ungraded_page?: string
    view?: string; per_page?: string; check?: string; page?: string; field?: string
    nevergeo_page?: string; nocity_page?: string; province_page?: string
    unres_page?: string; dismissed_page?: string
  }>
}) {
  await requireAdmin() // deployment layout carries the section view-gate (PR1)
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'deployment')
  // Guard names open the HR profile only for viewers who can see that section (else the link would bounce).
  const canViewEmployees = canViewSection(access, 'human-resources')
  const sp = (await searchParams) ?? {}
  const tab = normalizeAccessibilityTab(sp.tab)
  // `?sort=` is shared by all three tabs (one param, one active tab at a time).
  // Overdue + Submissions read it here; Travel parses its own inside
  // renderTravelTab, which already did.
  const overdueSort = parseSort(sp.sort)

  // The active tab's loader has no dependency on the metric strip — run them
  // together (they used to run strictly after; audit Tier-2 item 10a). The
  // shared active-profiles fetch inside loader.ts dedupes across all three.
  const overdueView = normalizeOverdueView(sp.view)
  // The chain SA groups, read ONCE per request for whichever view needs them (the All submissions filter picker + the By detachment grouping).
  const saGroupsPromise = tab === 'submissions' || (tab === 'overdue' && overdueView === 'detachments') ? createClient().then(loadChainSaGroups) : null
  // The numbers sit on the three list tabs only: the Form and Address flags tabs are not about them, so they skip the strip's reads
  // (a failed roster read must not take a healthy saved form or flag list down).
  const stripShown = tab === 'overdue' || tab === 'submissions' || tab === 'travel'
  const [metrics, complianceTrend, chase, overdueRows, submissionsTab, travelTab, saGroups] = await Promise.all([
    stripShown ? loadAccessibilityMetrics() : Promise.resolve(null),
    stripShown ? loadComplianceTrend() : Promise.resolve(null),
    // Org-wide No account tile on the strip's tabs; the Overdue tab's By detachment / By guard views read the same data (request-cached).
    stripShown ? loadChaseGuards() : Promise.resolve(null),
    tab === 'overdue' && overdueView === 'guards' ? loadOverdueRows() : Promise.resolve(null),
    tab === 'submissions' ? renderSubmissionsTab(sp, canViewEmployees, saGroupsPromise) : Promise.resolve(null),
    tab === 'travel'
      ? (normalizeTravelView(sp.view) === 'addresses'
          ? renderAddressFixView(sp, canEdit, canViewEmployees).then((node) => ({ node, trendFailed: false }))
          : renderTravelTab(sp, canEdit, canViewEmployees))
      : Promise.resolve(null),
    saGroupsPromise ?? Promise.resolve(null),
  ])
  // The Form tab: the live settings (with the editor's name) + the city list the guard form uses. Only admin-tier Deployment editors get the editor.
  const formTab = tab === 'form' ? await renderFormTab(!!access?.isAdmin && canEdit) : null
  const trendFailed = !!complianceTrend?.failed || !!travelTab?.trendFailed
  const rate = metrics ? complianceRate({ activeCount: metrics.activeCount, overdueCount: metrics.overdueCount }) : 0

  // The Overdue tab only. By guard: the account rows relabelled for the chase view, narrowed to ?detachment= (an id or 'none') from the SAME
  // chase guards the By detachment table counts. An unknown value is ignored.
  const overdue = tab === 'overdue' && chase ? await (async () => {
    const activeDetachment = await resolveChaseDetachment(sp.detachment, chase)
    const detachmentKey = activeDetachment?.key ?? null
    const splitRows = splitOverdueForChase(overdueRows ?? [], chase)
    const guardRows = detachmentKey
      ? filterOverdueRowsToGuards(splitRows, filterChaseByDetachments(chase, [detachmentKey]).guards)
      : splitRows

    // The By guard search (`?q=` = name or guard code) narrows the same rows before sorting and paging, so every page counts only the matches.
    const overdueQuery = overdueView === 'guards' && typeof sp.q === 'string' ? sp.q.trim() : ''
    const searchedRows = filterOverdueRowsByQuery(guardRows, overdueQuery)

    // Sort and page first, THEN read last sign-ins for the rows actually shown (one auth-admin read per login would otherwise repeat on every navigation).
    const builtSections = buildOverdueSections(sortOverdueRows(searchedRows, overdueSort), { ...sp, q: overdueQuery }, detachmentKey)
    const shown = new Map((await attachLastSignIns(builtSections.flatMap((s) => s.rows))).map((r) => [r.id, r]))
    const sections = builtSections.map((s) => ({ ...s, rows: s.rows.map((r) => shown.get(r.id) ?? r) }))
    return { activeDetachment, detachmentKey, overdueQuery, sections }
  })() : null

  return (
    <div className={cn(WIDE_PAGE, 'py-4 sm:py-6 space-y-6')}>
      <PageHeading title="Accessibility" caption="Guards confirm their home address and travel time every 15 days." />

      <LinkTabs
        label="Accessibility tabs"
        current={tab}
        items={ACCESSIBILITY_TABS.map((t) => ({ id: t.id, label: t.label, href: `?tab=${t.id}` }))}
      />

      {/* The numbers sit on the three list tabs only: the Form and Address flags tabs are not about them. */}
      {metrics && complianceTrend && chase && (
        <div className="space-y-3">
          <AccessibilityMetricStrip metrics={metrics} rate={rate} trend={complianceTrend.points} noAccountTotal={chase.noAccountTotal} />
          {trendFailed && (
            <Alert role="status" className="flex items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
              <TriangleAlert aria-hidden="true" />
              <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
                Couldn&apos;t load the trend. The numbers above are not affected.
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      {overdue && chase && (
        <div className="space-y-4">
          <OverdueViewSwitch view={overdueView} />
          {overdueView === 'detachments'
            ? <ChaseByDetachmentView rows={chase.rows} saGroups={saGroups?.groups ?? {}} saGroupsError={saGroups?.error ?? false} />
            : (
              <OverdueTabClient
                // Sorted over the FULL row set before paging (above) — slicing first would make page 2 a window onto the unsorted array.
                sections={overdue.sections}
                // "Nudge all" resolves the whole overdue set server-side: never + overdue + unlinked, whatever the filter.
                totalOverdue={(overdueRows ?? []).length}
                sort={overdueSort}
                q={overdue.overdueQuery}
                canEdit={canEdit}
                canViewEmployees={canViewEmployees}
                activeDetachment={overdue.detachmentKey}
                activeDetachmentName={overdue.activeDetachment?.name ?? null}
                reminderCheckFailed={(overdueRows ?? []).some((r) => r.reminderCheckFailed)}
              />
            )}
        </div>
      )}
      {tab === 'submissions' && submissionsTab}
      {tab === 'travel' && travelTab?.node}
      {tab === 'form' && formTab}
      {tab === 'flags' && (
        <AddressFlagsView basePath="/dashboard/admin/deployment/accessibility" baseParams={{ tab: 'flags' }} view={normalizeFlagsView(sp.view)} pageRaw={sp.page} fieldRaw={sp.field} canViewEmployees={canViewEmployees} />
      )}
    </div>
  )
}

function clampPage(raw: string | undefined): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** "By guard | By detachment": two links, the current one marked. Both land on the Overdue tab; By guard is the default view (no param). */
function OverdueViewSwitch({ view }: { view: 'guards' | 'detachments' }) {
  return (
    <LinkTabs
      label="Overdue view"
      current={view}
      items={[
        { id: 'guards', label: 'By guard', href: '?tab=overdue' },
        { id: 'detachments', label: 'By detachment', href: '?tab=overdue&view=detachments' },
      ]}
    />
  )
}

async function renderSubmissionsTab(sp: {
  q?: string; from?: string; to?: string; changed_page?: string; no_changes_page?: string
  sort?: string; detachment?: string; sagroup?: string; check?: string
}, canViewEmployees: boolean, saGroupsPromise: Promise<Awaited<ReturnType<typeof loadChainSaGroups>>> | null) {
  const q = (sp.q ?? '').trim()
  const from = sp.from ?? ''
  const to = sp.to ?? ''
  const fromDate = from || null
  const toDate = to || null
  // This tab is truly server-paginated, so the sort has to reach the ORDER BY
  // — a page-local re-sort would only shuffle the visible 25.
  const sort = parseSort(sp.sort)

  const pageKeys = { changed: 'changed_page', no_changes: 'no_changes_page' } as const
  const pages = { changed: clampPage(sp.changed_page), no_changes: clampPage(sp.no_changes_page) }

  // Scope: ?detachment= (an id) wins over ?sagroup= (a chain SA group key); an unknown or stale value is ignored. A failed SA read drops the
  // SA picker and filter (the detachment filter still works).
  const sa = (await saGroupsPromise) ?? { groups: {}, error: false }
  const scope = resolveSubmissionScope({ detachment: sp.detachment ?? null, saGroup: sp.sagroup ?? null, groups: sa.groups })
  const detachmentId = scope.detachmentIds && !scope.label ? scope.detachmentIds[0] : null
  // A failed name read leaves the chip saying "selected" and a side-check warning says why (never a silent fallback).
  const nameRead = detachmentId
    ? await (await createClient()).from('detachments').select('name').eq('id', detachmentId).maybeSingle()
    : null
  const detachmentName = (nameRead?.data as { name: string | null } | null)?.name ?? null
  const detachmentNameFailed = !!nameRead?.error
  const detachmentIds = scope.detachmentIds
  // ?check= (an unknown value is no filter): the filtered list reads with the admin client behind the loader's own admin + Deployment gate.
  const check = normalizeCheckFilter(sp.check)

  const [changedSection, noChangesSection] = await Promise.all([
    loadSubmissionsSection({ status: 'changed', page: pages.changed, q, fromDate, toDate, sort, detachmentIds, check }),
    loadSubmissionsSection({ status: 'no_changes', page: pages.no_changes, q, fromDate, toDate, sort, detachmentIds, check }),
  ])
  const sectionByStatus = { changed: changedSection, no_changes: noChangesSection } as const

  const hrefFor = (statusId: 'changed' | 'no_changes', page: number): string => {
    const params = new URLSearchParams()
    params.set('tab', 'submissions')
    if (q) params.set('q', q)
    if (from) params.set('from', from)
    if (to) params.set('to', to)
    // Carry the active sort — rebuilt-from-scratch hrefs would otherwise drop
    // it and a Next click would revert the table to newest-first.
    if (sp.sort) params.set('sort', sp.sort)
    if (check) params.set('check', check)
    if (detachmentId) params.set('detachment', detachmentId)
    else if (sp.sagroup && scope.label) params.set('sagroup', sp.sagroup)
    for (const [id, key] of Object.entries(pageKeys) as Array<['changed' | 'no_changes', string]>) {
      const p = id === statusId ? page : pages[id]
      if (p > 1) params.set(key, String(p))
    }
    return `?${params.toString()}`
  }

  const sections: SectionPayload<SubmissionRow>[] = SUBMISSIONS_TAXONOMY.map((taxonomy) => {
    const id = taxonomy.id as 'changed' | 'no_changes'
    const section = sectionByStatus[id]
    const maxPage = Math.max(1, Math.ceil(section.total / SUBMISSIONS_PAGE_SIZE))
    return {
      taxonomy,
      rows: section.rows,
      totalRows: section.total,
      loadFailed: section.failed === true,
      page: section.page,
      perPage: SUBMISSIONS_PAGE_SIZE,
      prevHref: section.page > 1 ? hrefFor(id, section.page - 1) : null,
      nextHref: section.page < maxPage ? hrefFor(id, section.page + 1) : null,
    }
  })

  const searchCapped = changedSection.searchCapped || noChangesSection.searchCapped
  return (
    <SubmissionsTabClient
      sections={sections} q={q} from={from} to={to} sort={sort} searchCapped={searchCapped} canViewEmployees={canViewEmployees}
      activeDetachment={detachmentId} activeDetachmentName={detachmentName} detachmentNameFailed={detachmentNameFailed} activeCheck={check} saGroupsError={sa.error}
      saGroupOptions={saGroupOptions(sa.groups)} activeSaGroup={detachmentId ? null : scope.label ? sp.sagroup ?? null : null}
      activeSaGroupLabel={detachmentId ? null : scope.label} saGroupOverCap={scope.overCap}
    />
  )
}

// Column sort. Every key matches a ColumnDef.sortable.key in travel-columns.tsx,
// which in turn names a TravelRow field — so the accessor is the field itself.
// `verificationRank` is why the Verification column sorts worst-first rather
// than alphabetically by state name.
const TRAVEL_SORT_FIELD: Record<string, (r: TravelRow) => string | number | null> = {
  guardName:        (r) => r.guardName,
  detachmentName:   (r) => r.detachmentName,
  city:             (r) => r.city,
  empStatus:        (r) => r.empStatus,
  claimedMinutes:   (r) => r.claimedMinutes,
  computedMinutes:  (r) => r.computedMinutes,
  grade:            (r) => r.grade,
  verificationRank: (r) => r.verificationRank,
  lastConfirmedAt:  (r) => r.lastConfirmedAt,
}

// Sort the FULL section bucket before pagination slices it, so the ordering
// spans every row rather than shuffling the visible page. No/unknown sort keeps
// the loader's own full_name order. Nulls sort last in BOTH directions.
function sortTravelRows(rows: TravelRow[], sort: SortState): TravelRow[] {
  const get = sort ? TRAVEL_SORT_FIELD[sort.key] : undefined
  if (!sort || !get) return rows
  const mul = sort.dir === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const av = get(a), bv = get(b)
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * mul
    return String(av).localeCompare(String(bv)) * mul
  })
}

async function renderTravelTab(
  sp: {
    q?: string; grade?: string; detachment?: string; empStatus?: string; sort?: string
    flagged_page?: string; graded_page?: string; ungraded_page?: string
  },
  canEdit: boolean,
  canViewEmployees: boolean,
) {
  const q = (sp.q ?? '').trim()
  const grade = (sp.grade ?? '').toUpperCase()
  const detachment = sp.detachment ?? ''
  const empStatus = sp.empStatus ?? ''
  const sortRaw = sp.sort ?? ''
  const parsedSort = parseSort(sortRaw)

  const [{ rows, stats, grandTotal }, trend] = await Promise.all([
    loadTravelRows({
      q,
      grade: grade || undefined,
      detachment: detachment || undefined,
      empStatus: empStatus || undefined,
    }),
    loadTravelTrend(),
  ])

  const pageKeys = {
    flagged: 'flagged_page', graded: 'graded_page', ungraded: 'ungraded_page',
  } as const
  type TravelSectionId = keyof typeof pageKeys
  const pages: Record<TravelSectionId, number> = {
    flagged: clampPage(sp.flagged_page),
    graded: clampPage(sp.graded_page),
    ungraded: clampPage(sp.ungraded_page),
  }

  const hrefFor = (statusId: TravelSectionId, page: number): string => {
    const params = new URLSearchParams()
    params.set('tab', 'travel')
    if (q) params.set('q', q)
    if (grade) params.set('grade', grade)
    if (detachment) params.set('detachment', detachment)
    if (empStatus) params.set('empStatus', empStatus)
    if (sortRaw) params.set('sort', sortRaw)
    for (const [id, key] of Object.entries(pageKeys) as Array<[TravelSectionId, string]>) {
      const p = id === statusId ? page : pages[id]
      if (p > 1) params.set(key, String(p))
    }
    return `?${params.toString()}`
  }

  const sections: SectionPayload<TravelRow>[] = TRAVEL_TAXONOMY.map((taxonomy) => {
    const id = taxonomy.id as TravelSectionId
    const all = sortTravelRows(rows.filter((r) => r.status === id), parsedSort)
    const maxPage = Math.max(1, Math.ceil(all.length / TRAVEL_PAGE_SIZE))
    const page = Math.min(pages[id], maxPage)
    return {
      taxonomy,
      rows: all.slice((page - 1) * TRAVEL_PAGE_SIZE, page * TRAVEL_PAGE_SIZE),
      totalRows: all.length,
      page,
      perPage: TRAVEL_PAGE_SIZE,
      prevHref: page > 1 ? hrefFor(id, page - 1) : null,
      nextHref: page < maxPage ? hrefFor(id, page + 1) : null,
    }
  })

  const visible = sections.flatMap((s) => s.rows)
  const atSiteSince = Object.fromEntries(
    await loadAtSiteSince(createAdminClient(), visible.map((r) => ({ employeeId: r.id, detachmentId: r.detachmentId }))),
  )

  // `rows` is already filtered by `detachment` (loadTravelRows applies it
  // before pagination slices sections), so every row here carries the right
  // name — unlike the client's `visibleRows`, which only sees page 1 of each
  // section and can miss a detachment whose matches all sit past page 1.
  const activeDetachmentName = detachment
    ? rows.find((r) => r.detachmentId === detachment)?.detachmentName ?? null
    : null

  const node = (
    <TravelTabClient
      sections={sections}
      stats={stats}
      canEdit={canEdit}
      canViewEmployees={canViewEmployees}
      q={q}
      activeGrade={grade || null}
      activeDetachment={detachment || null}
      activeDetachmentName={activeDetachmentName}
      activeEmpStatus={empStatus || null}
      grandTotal={grandTotal}
      allVisibleRows={rows}
      trend={trend}
      sortRaw={sortRaw || null}
      atSiteSince={atSiteSince}
      today={getRequestTodayPHT()}
    />
  )
  return { node, trendFailed: trend.failed }
}

// Column sort for the address-fix worklist. Keys match
// address-fix-columns.tsx sortable keys.
const ADDRESS_SORT_FIELD: Record<string, (r: TravelRow) => string | number | null> = {
  guardName:      (r) => r.guardName,
  detachmentName: (r) => r.detachmentName,
  city:           (r) => r.city,
  km:             (r) => r.km,
}

/** Explicit sort when ?sort= is present; otherwise the worklist default:
 *  km DESC (worst fake-or-real distance first), except the never-geocoded
 *  section which has no km and falls back to the loader's name order. */
function sortAddressRows(rows: TravelRow[], sort: SortState, categoryId: AddressFixCategory): TravelRow[] {
  const get = sort ? ADDRESS_SORT_FIELD[sort.key] : undefined
  if (!sort || !get) {
    if (categoryId === 'never_geocoded') return rows // loader order = full_name asc
    return [...rows].sort((a, b) => {
      if (a.km === null && b.km === null) return 0
      if (a.km === null) return 1
      if (b.km === null) return -1
      return b.km - a.km
    })
  }
  const mul = sort.dir === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const av = get(a), bv = get(b)
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * mul
    return String(av).localeCompare(String(bv)) * mul
  })
}

async function renderAddressFixView(
  sp: {
    q?: string; detachment?: string; sort?: string
    nevergeo_page?: string; nocity_page?: string; province_page?: string
    unres_page?: string; dismissed_page?: string
  },
  canEdit: boolean,
  canViewEmployees: boolean,
) {
  const q = (sp.q ?? '').trim()
  const detachment = sp.detachment ?? ''
  const sortRaw = sp.sort ?? ''
  const parsedSort = parseSort(sortRaw)

  const { rows, stats } = await loadTravelRows({
    q: q || undefined,
    detachment: detachment || undefined,
  })
  const worklist = rows.filter((r) => r.addressFixCategory !== null)

  const pageKeys = {
    never_geocoded: 'nevergeo_page', no_city: 'nocity_page',
    province_as_city: 'province_page', unresolvable: 'unres_page',
    dismissed: 'dismissed_page',
  } as const
  const pages: Record<AddressFixCategory, number> = {
    never_geocoded: clampPage(sp.nevergeo_page),
    no_city: clampPage(sp.nocity_page),
    province_as_city: clampPage(sp.province_page),
    unresolvable: clampPage(sp.unres_page),
    dismissed: clampPage(sp.dismissed_page),
  }

  const hrefFor = (categoryId: AddressFixCategory, page: number): string => {
    const params = new URLSearchParams()
    params.set('tab', 'travel')
    params.set('view', 'addresses')
    if (q) params.set('q', q)
    if (detachment) params.set('detachment', detachment)
    if (sortRaw) params.set('sort', sortRaw)
    for (const [id, key] of Object.entries(pageKeys) as Array<[AddressFixCategory, string]>) {
      const p = id === categoryId ? page : pages[id]
      if (p > 1) params.set(key, String(p))
    }
    return `?${params.toString()}`
  }

  const sections: SectionPayload<TravelRow>[] = ADDRESS_FIX_TAXONOMY.map((taxonomy) => {
    const id = taxonomy.id as AddressFixCategory
    const all = sortAddressRows(worklist.filter((r) => r.addressFixCategory === id), parsedSort, id)
    const maxPage = Math.max(1, Math.ceil(all.length / ADDRESS_FIX_PAGE_SIZE))
    const page = Math.min(pages[id], maxPage)
    return {
      taxonomy,
      rows: all.slice((page - 1) * ADDRESS_FIX_PAGE_SIZE, page * ADDRESS_FIX_PAGE_SIZE),
      totalRows: all.length,
      page,
      perPage: ADDRESS_FIX_PAGE_SIZE,
      prevHref: page > 1 ? hrefFor(id, page - 1) : null,
      nextHref: page < maxPage ? hrefFor(id, page + 1) : null,
    }
  })

  // `worklist` is filtered from `rows`, which loadTravelRows already scoped
  // to `detachment` — the full filtered set, not a paged slice.
  const activeDetachmentName = detachment
    ? worklist.find((r) => r.detachmentId === detachment)?.detachmentName ?? null
    : null

  return (
    <AddressFixTabClient
      sections={sections}
      counts={stats.addressFixCounts}
      routableToday={stats.routablePreciseCount}
      canEdit={canEdit}
      canViewEmployees={canViewEmployees}
      q={q}
      activeDetachment={detachment || null}
      activeDetachmentName={activeDetachmentName}
      grandTotal={worklist.length}
      sortRaw={sortRaw || null}
    />
  )
}

async function renderFormTab(canSave: boolean) {
  const [loaded, { options: cityOptions, degraded: cityDegraded }] = await Promise.all([
    loadAccessibilityFormSettings({ includeEditor: true }),
    loadGuardCityOptions(),
  ])
  return (
    <FormTabClient
      initial={loaded.settings}
      initialRevision={loaded.revision}
      updatedAt={loaded.updatedAt}
      updatedBy={loaded.updatedBy}
      available={loaded.available}
      loadFailed={loaded.loadFailed}
      canSave={canSave}
      cityOptions={cityOptions}
      cityDegraded={cityDegraded}
    />
  )
}
