// The detachments list's data load + render, split out of page.tsx so a test can drive it directly (a page
// module may not export anything beyond the route contract). A Server Component: the page streams it inside a
// <Suspense> boundary after auth + the default-view redirect have run in the shell.
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { redirect } from 'next/navigation'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import { readPinnedDetachmentIds } from '@/lib/dashboard/actions/my-sites'
import { buildActiveFilters, parseDetachmentFilterFromParams, type DetachmentFilter } from '@/lib/detachments/filter'
import { resolveAndApplyPreset } from '@/lib/detachments/apply-filters'
import { loadFilteredDetachmentRows, loadIdofDetachmentIds, loadFacetRows, loadClientListForSearch, loadClientGroupsForFilter } from './list-loader'
import DetachmentsClient from './DetachmentsClient'
import SuggestedGroupingsCard from './SuggestedGroupingsCard'
import { LENS_DESCRIPTORS } from './map/lens-registry'
import { exportColumns, exportFilename } from './export-loader'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import type { DetachmentRow } from './detachment-config'
import type { DetachmentStatus } from '@/types/master-lists'
import { loadDetachmentDrift, driftingIdSet, type DriftInput, type DriftCell } from '@/lib/detachments/drift'
import { completenessScore, type RemediationRow } from '@/lib/detachments/remediation'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadGroupingSuggestions } from '@/lib/detachments/grouping-suggestions'
import { loadClientRequirements } from '@/lib/client-requirements/load'
import { effectiveUniform } from '@/lib/client-requirements/resolve'

const PAGE_SIZE = 50
const SECTION_ORDER: DetachmentStatus[] = ['operational', 'single_post', 'terminated']
const PAGE_PARAM: Record<DetachmentStatus, keyof SearchParams> = {
  operational: 'operational_page',
  single_post: 'single_post_page',
  terminated:  'terminated_page',
}

export interface SearchParams {
  area?: string
  city?: string
  company?: string
  client_group?: string
  status?: string
  q?: string
  my_sites?: string
  preset?: string
  relation?: string
  operational_page?: string
  single_post_page?: string
  terminated_page?: string
  per_page?: string
  sort?: string
}

type RawRow = {
  id: string
  detachment_id: string | null
  name: string
  area: string | null
  city: string | null
  status: DetachmentStatus
  client_id: string | null
  contact_number: string | null
  email: string | null
  address_1: string | null
  address_2: string | null
  uniform_type: string | null
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
  shift_cutoff_time: string | null
  drift?: DriftCell
  completeness?: number
  start_date: string | null
  end_date: string | null
  client_email_recipients: string[] | null
  primary_contact: string | null
  latitude: number | null
  longitude: number | null
  is_dar_enabled: boolean | null
  parent_detachment_id: string | null
  clients: { id: string; name: string; client_number: number | null; client_groups: { id: string; name: string } | null } | null
}

// Default ordering when no explicit column sort is active: numeric by ID,
// blanks last, name as the tiebreaker.
function sortRows(rows: RawRow[]): RawRow[] {
  return [...rows].sort((a, b) => {
    const an = parseInt(a.detachment_id ?? '', 10)
    const bn = parseInt(b.detachment_id ?? '', 10)
    const aNaN = isNaN(an), bNaN = isNaN(bn)
    if (aNaN && bNaN) return (a.name ?? '').localeCompare(b.name ?? '')
    if (aNaN) return 1
    if (bNaN) return -1
    return an - bn
  })
}

// Column sort. `key` matches ColumnDef.sortable.key in detachment-config.tsx.
// `id` sorts numerically (IDs are "8","13","112"); the rest are A–Z text.
const SORT_FIELD: Record<string, (r: RawRow) => string | number | null> = {
  id:           (r) => { const n = parseInt(r.detachment_id ?? '', 10); return isNaN(n) ? null : n },
  name:         (r) => r.name ?? null,
  area:         (r) => r.area ?? null,
  city:         (r) => r.city ?? null,
  company:      (r) => r.clients?.name ?? null,
  client_number: (r) => r.clients?.client_number ?? null,
  client_group: (r) => r.clients?.client_groups?.name ?? null,
  drift:        (r) => r.drift?.sortValue ?? null,
  completeness: (r) => r.completeness ?? null,
}

// Sort the FULL filtered bucket before pagination slices it (so every row is
// ordered, not just the visible page). Falls back to the default ID order when
// no/unknown sort is active. Nulls always sort last regardless of direction.
function sortRowsBy(rows: RawRow[], sort: SortState): RawRow[] {
  const get = sort ? SORT_FIELD[sort.key] : undefined
  if (!sort || !get) return sortRows(rows)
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

export default async function DetachmentsContent({ params }: { params: SearchParams }) {
  // The RBAC snapshot costs a couple of hundred ms. So start it here and await it
  // with the first reads (client list, groups, requirements), overlapping it with
  // them instead of stalling them behind it. The Clients section check that follows
  // those reads uses it. (requireAdmin() in page.tsx already gated the route.)
  const accessP = getAdminAccess()
  const supabase = await createClient()
  // Site and company contact details (the list columns, completeness and the contact presets) are read by the server:
  // requireAdmin() in page.tsx (this component's only caller) gates the route, and the Clients section check below runs
  // before the first of those reads.
  const contactsDb = createAdminClient()

  // Suggested main / sub groupings (the card above the table): started here so it overlaps the main query, and only for
  // an admin who can edit Clients (the card's three actions are Clients writes). A failed read hides the card — it is
  // advisory, and must never take the list down. Awaited at the bottom.
  const groupingP = accessP.then((a) => (canEditSection(a, 'clients') ? loadGroupingSuggestions(supabase, getRequestTodayPHT()) : null))
    .catch((error: unknown) => {
      console.error('[detachments] grouping suggestions failed', { error })
      return null
    })

  // Shared URL→filter parse (the map loader uses the SAME helper so pins match
  // the table for the same URL — notably the `my_sites=1` flag).
  const filter: DetachmentFilter = parseDetachmentFilterFromParams(
    params as Record<string, string | string[] | undefined>,
  )
  const perPage = Math.max(10, Math.min(200, parseInt(params.per_page ?? String(PAGE_SIZE), 10) || PAGE_SIZE))

  let pinnedIds: string[] = []
  let zeroPins = false
  if (filter.mySites) {
    pinnedIds = await readPinnedDetachmentIds()
    if (pinnedIds.length === 0) zeroPins = true
  }

  // One scan of detachments serves all three facets (area / city / company) —
  // was three separate single-column scans of the same ~632 rows. The unfiltered
  // grand-total count is hoisted in here too (was a serial query at the end).
  //
  // Of the three, only the clients list is needed to BUILD the main query (a
  // search token also matches company names, which have to be expanded to client
  // ids first). The facet scan and the count are started here but awaited AFTER
  // the main query, so they overlap it instead of adding their round-trip in
  // front of every navigation.
  const facetsAndTotalP = Promise.all([
    // Paged (fetchAllRows, id tiebreak): a plain select is capped at 1,000 rows and would under-count the facets.
    loadFacetRows(supabase),
    supabase.from('detachments').select('id', { count: 'exact', head: true }),
  ])
  // fetchAllRows REJECTS on a read error (unlike a bare select). This promise is awaited much later, so mark it
  // handled now — otherwise a rejection landing while the main query is still running is an unhandled rejection.
  // The later `await` still throws normally.
  facetsAndTotalP.catch(() => {})
  // Paged + error-checked (see list-loader.ts): a failed read propagates to the error boundary.
  const [clientList, clientGroups, clientReqs, access] = await Promise.all([loadClientListForSearch(supabase), loadClientGroupsForFilter(supabase), loadClientRequirements(supabase), accessP])
  if (!canViewSection(access, 'clients')) redirect('/dashboard')
  const clientNames: Record<string, string> = {}
  for (const c of clientList) clientNames[c.id] = c.name
  const groupNames: Record<string, string> = {}
  for (const g of clientGroups) groupNames[g.id] = g.name

  const qTokens = filter.q ? tokenizeDetachmentSearch(filter.q) : []

  let allRows: RawRow[] = []
  if (!zeroPins) {
    // Paged like bulk's resolver (PostgREST caps one read at 1,000 rows) so the list, its section totals and
    // "select all matching" can never disagree. Fresh builder per page, unique id tiebreak — see list-loader.ts.
    allRows = await loadFilteredDetachmentRows<RawRow>(contactsDb, filter, { clientList, pinnedIds, qTokens })

    // JS anti-join presets (the id-sets can exceed .in()/URL limits, so never
    // feed them into the query). Only fetch the set the active preset needs.
    allRows = await resolveAndApplyPreset(supabase, allRows, filter, clientList, contactsDb)

    // Drift is computed for the FULL filtered set (sort + filter need every row,
    // not just the visible page). Only explicit-window stores hit the IDOF load.
    const today = getRequestTodayPHT()
    const driftInputs: DriftInput[] = allRows.map((r) => ({
      id: r.id, name: r.name, status: r.status,
      duty_ds_start: r.duty_ds_start, duty_ds_end: r.duty_ds_end,
      duty_ns_start: r.duty_ns_start, duty_ns_end: r.duty_ns_end,
      shift_cutoff_time: r.shift_cutoff_time,
    }))
    // Drift and the IDOF-presence lookup are independent — drift needs the
    // per-row duty windows, while the IDOF lookup is a flat scan of
    // idof_entries — so run them concurrently to save one DB round-trip.
    const [driftCells, idofSet] = await Promise.all([
      loadDetachmentDrift(supabase, driftInputs, today),
      loadIdofDetachmentIds(supabase),
    ])
    for (const r of allRows) r.drift = driftCells.get(r.id)
    if (filter.preset === 'drifting') {
      const ids = driftingIdSet(driftCells)
      allRows = allRows.filter((r) => ids.has(r.id))
    }

    // Completeness score: compute a score for every row (using which
    // detachments have at least one IDOF entry, fetched above) so the column +
    // sort work across all sections.
    for (const r of allRows) {
      const cRow: RemediationRow = {
        id: r.id, name: r.name, status: r.status, client_id: r.client_id,
        client_email_recipients: r.client_email_recipients ?? [],
        contact_number: r.contact_number, email: r.email,
        primary_contact: r.primary_contact ?? null,
        start_date: r.start_date, end_date: r.end_date ?? null,
        address_1: r.address_1,
        latitude: r.latitude ?? null, longitude: r.longitude ?? null,
        hasIdof: idofSet.has(r.id), incidentCount: 0,
      }
      r.completeness = completenessScore(cRow)
      // Read for the score only: the list does not show these, so they do not go to the client component.
      delete (r as Partial<RawRow>).primary_contact
      delete (r as Partial<RawRow>).client_email_recipients
    }
  }

  // The two filter-independent reads started above have been running underneath
  // the main query and everything derived from it.
  const [facets, { count: grandTotal }] = await facetsAndTotalP
  const areas = [...new Set(facets.map((r) => r.area).filter((a): a is string => !!a))].sort()
  const cities = [...new Set(facets.map((r) => r.city).filter((c): c is string => !!c))].sort()

  // Faceted counts (full universe) shown beside each filter option. `tally`
  // skips nulls, so the unfiltered scan yields identical counts to the old
  // per-column `.not('… ','is',null)` queries.
  const tally = (rows: { [k: string]: string | null }[] | null, key: string): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const r of rows ?? []) { const v = r[key]; if (v) out[v] = (out[v] ?? 0) + 1 }
    return out
  }
  const areaCounts = tally(facets, 'area')
  const cityCounts = tally(facets, 'city')
  const companyCounts = tally(facets, 'client_id')
  // Sites per Client Group in the same facet scan ('none' = the company has no group, or the site has no company).
  const groupOfClient = new Map(clientList.map((c) => [c.id, c.client_group_id]))
  const groupCounts: Record<string, number> = {}
  for (const r of facets) {
    const g = (r.client_id ? groupOfClient.get(r.client_id) : null) ?? 'none'
    groupCounts[g] = (groupCounts[g] ?? 0) + 1
  }

  const buckets: Record<DetachmentStatus, RawRow[]> = { operational: [], single_post: [], terminated: [] }
  for (const r of allRows) {
    if (buckets[r.status]) buckets[r.status].push(r)
  }

  const parsedSort = parseSort(params.sort)
  const sectionSlices: { statusId: DetachmentStatus; slice: RawRow[]; total: number; page: number }[] = []
  const visibleRows: RawRow[] = []
  for (const status of SECTION_ORDER) {
    const sorted = sortRowsBy(buckets[status], parsedSort)
    const total = sorted.length
    const totalPages = Math.max(1, Math.ceil(total / perPage))
    const requested = Math.max(1, parseInt(params[PAGE_PARAM[status]] ?? '1', 10) || 1)
    const page = Math.min(requested, totalPages)
    const slice = sorted.slice((page - 1) * perPage, page * perPage)
    sectionSlices.push({ statusId: status, slice, total, page })
    visibleRows.push(...slice)
  }

  const visibleIds = visibleRows.map((d) => d.id)
  const dcMap = new Map<string, { name: string | null; contact: string | null }>()
  const clusterMap = new Map<string, string[]>()
  type DcRow = { detachment_id: string; employees: { id: string; full_name: string | null } | null }
  type OwnSupRow = { detachment_id: string; employee_id: string | null }
  if (visibleIds.length > 0) {
    // `visibleIds` spans all THREE status sections at once, each paged
    // independently at `perPage` (default 50, up to 200) — so this is ~150 ids
    // on the default view and up to 600 at max page size, well past the point
    // where Vercel truncates the query string and the DC / supervisor columns
    // silently come back blank for the rows past the cut. Chunk the filter.
    const [dcRows, ownSups] = await Promise.all([
      // contact_number dropped from this embed — closed to `authenticated` by
      // the employees column grant; fetched below via loadEmployeePii keyed
      // by the `id` this embed still carries.
      selectAllInChunks<DcRow>(visibleIds, (chunk) =>
        supabase.from('detachment_supervisors')
          .select('detachment_id, employees!inner(id, full_name)')
          .in('detachment_id', chunk).eq('position', 'Detachment Commander')),
      selectAllInChunks<OwnSupRow>(visibleIds, (chunk) =>
        supabase.from('detachment_supervisors')
          .select('detachment_id, employee_id')
          .in('detachment_id', chunk).neq('position', 'Detachment Commander')),
    ])
    // Detachment Commander phone numbers — closed to `authenticated` by the
    // employees column grant. requireAdmin() in page.tsx (the route shell that
    // renders DetachmentsContent) gates this whole route.
    const dcPiiByEmp = await loadEmployeePii(
      dcRows.map((r) => r.employees?.id ?? null),
      ['contact_number'],
      'requireAdmin() in clients/detachments/page.tsx (the only caller of DetachmentsContent)',
    )
    for (const row of dcRows) {
      dcMap.set(row.detachment_id, {
        name: row.employees?.full_name ?? null,
        contact: row.employees ? (dcPiiByEmp.get(row.employees.id)?.contact_number ?? null) : null,
      })
    }
    const supEmpIds = [...new Set(ownSups.map((r) => r.employee_id).filter((x): x is string => !!x))]
    type AllSupRow = { detachment_id: string; employee_id: string }
    // Chunked because the id list can outrun the query-string limit — but the
    // chunks are independent, so they go out together. This loop used to await
    // each chunk in turn, paying one full round-trip per 50 ids.
    const allSups = await selectAllInChunks<AllSupRow>(supEmpIds, (chunk) =>
      supabase.from('detachment_supervisors')
        .select('detachment_id, employee_id')
        .in('employee_id', chunk).neq('position', 'Detachment Commander'))
    const empToDets = new Map<string, Set<string>>()
    for (const r of allSups) {
      if (!empToDets.has(r.employee_id)) empToDets.set(r.employee_id, new Set())
      empToDets.get(r.employee_id)!.add(r.detachment_id)
    }
    const detToOwnEmps = new Map<string, string[]>()
    for (const r of ownSups) {
      if (!r.employee_id) continue
      if (!detToOwnEmps.has(r.detachment_id)) detToOwnEmps.set(r.detachment_id, [])
      detToOwnEmps.get(r.detachment_id)!.push(r.employee_id)
    }
    for (const detId of visibleIds) {
      const cluster = new Set<string>([detId])
      for (const empId of detToOwnEmps.get(detId) ?? []) {
        const dets = empToDets.get(empId)
        if (dets) for (const d of dets) cluster.add(d)
      }
      clusterMap.set(detId, [...cluster])
    }
  }

  const grouping = await groupingP
  const canEdit = canEditSection(access, 'clients')
  // Roster Builder lives under the deployment section — gate the map's roster
  // affordances (per-pin "Staff this site" link + the critically-short worklist)
  // so a clients-only admin never dead-links into a deployment tool.
  const canRoster = canViewSection(access, 'deployment')
  // Filing a movement needs Deployment EDIT (adminSubmitMovement -> requireSectionEdit('deployment')); a Deployment
  // viewer keeps "File request" but gets the request modal pinned to requests (lockKind), as on the roster.
  const canFileMovement = canEditSection(access, 'deployment')
  // Merging a duplicate store is Super Admin only (merge-actions.ts enforces it again).
  const canMerge = access?.isSuperAdmin === true
  // Map lenses this admin may see (Coverage = clients; Workforce = deployment OR
  // discipline). Plain data across the RSC boundary — the lens loaders re-gate
  // server-side as defense-in-depth.
  const accessibleLenses = LENS_DESCRIPTORS
    .filter((l) => l.rbacSections.some((s) => canViewSection(access, s)))
    .map((l) => ({ key: l.key, label: l.label }))
  // Heat metric sections this admin may view (Map PR8): density/under = clients;
  // movements/requests = deployment; discipline = discipline; critical_incidents =
  // reports-sa (ci-stats Task 16) — without this the metric registry entry exists
  // but never appears in the picker. Plain data across RSC.
  const heatSections = ['clients', 'deployment', 'discipline', 'reports-sa'].filter((s) => canViewSection(access, s))
  // Trouble lens per-section access (E7): threaded as plain data so category chips
  // render gated immediately, before the lazy trouble-events load completes.
  const troubleAccess = {
    deployment: canViewSection(access, 'deployment'),
    manhour:    canViewSection(access, 'manhour'),
    discipline: canViewSection(access, 'discipline'),
  }

  // Main / sub pills come from the WHOLE universe (the facet scan rows), never the filtered rows, so a filter can't hide a link.
  const nameById = new Map<string, string>()
  const subCountById = new Map<string, number>()
  for (const d of facets) {
    nameById.set(d.id, d.name)
    if (d.parent_detachment_id) subCountById.set(d.parent_detachment_id, (subCountById.get(d.parent_detachment_id) ?? 0) + 1)
  }
  const relationOf = (r: RawRow): DetachmentRow['relation'] => {
    if (r.parent_detachment_id) return { kind: 'sub', mainName: nameById.get(r.parent_detachment_id) ?? 'main detachment' }
    const subCount = subCountById.get(r.id) ?? 0
    return subCount > 0 ? { kind: 'main', subCount } : null
  }

  const toRow = (r: RawRow): DetachmentRow => ({
    id: r.id, detachment_id: r.detachment_id, name: r.name, area: r.area, city: r.city, status: r.status,
    client_id: r.client_id, client_name: r.clients?.name ?? null,
    client_number: r.clients?.client_number ?? null, client_group_name: r.clients?.client_groups?.name ?? null,
    contact_number: r.contact_number, email: r.email, address_1: r.address_1, address_2: r.address_2,
    uniform_type: effectiveUniform(clientReqs.get(r.client_id ?? '')?.values, r.uniform_type), duty_ds_start: r.duty_ds_start, start_date: r.start_date, end_date: r.end_date ?? null,
    dc_name: dcMap.get(r.id)?.name ?? null, dc_contact: dcMap.get(r.id)?.contact ?? null,
    roster_cluster_ids: clusterMap.get(r.id) ?? [r.id],
    drift: r.drift ?? { status: 'none', sortValue: null, tooltip: null },
    completeness: r.completeness ?? 0,
    relation: relationOf(r),
  })

  const sections = sectionSlices
    // When a status filter is active the query already narrows to one bucket;
    // skip other sections (total === 0) so they don't render misleading empty
    // "You're all caught up" blocks.
    .filter((s) => !filter.status || s.total > 0)
    .map((s) => ({
      statusId: s.statusId,
      rows: s.slice.map(toRow),
      totalRows: s.total,
      page: s.page,
    }))
  const totalMatching = sectionSlices.reduce((sum, s) => sum + s.total, 0)
  const activeFilters = buildActiveFilters(filter, clientNames, undefined, groupNames)

  // (grandTotal — "X of N detachments" in the result summary — is fetched in
  // the parallel batch near the top of this function.)

  // Export rows are fetched on demand (click) via a server action, not
  // eagerly serialized into every page render.
  const exportParams = { area: params.area, city: params.city, company: params.company, client_group: filter.clientGroup, q: params.q, preset: filter.preset, status: filter.status, relation: filter.relation, my_sites: filter.mySites ? '1' : undefined }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
      {grouping && <SuggestedGroupingsCard pairs={grouping.pairs} dismissed={grouping.dismissed} />}
      <DetachmentsClient
        sections={sections}
        perPage={perPage}
        canEdit={canEdit}
        canRoster={canRoster}
        canFileMovement={canFileMovement}
        canMerge={canMerge}
        accessibleLenses={accessibleLenses}
        heatSections={heatSections}
        troubleAccess={troubleAccess}
        filter={filter}
        clientNames={clientNames}
        groupNames={groupNames}
        activeFilters={activeFilters}
        totalMatching={totalMatching}
        grandTotal={grandTotal ?? 0}
        areas={areas}
        cities={cities}
        clients={clientList}
        areaCounts={areaCounts}
        cityCounts={cityCounts}
        companyCounts={companyCounts}
        groups={clientGroups}
        hasClientGroups={clientGroups.length > 0}
        groupCounts={groupCounts}
        pinnedCount={pinnedIds.length}
        showMySites={pinnedIds.length > 0 || filter.mySites === true}
        exportParams={exportParams}
        exportFilename={`${exportFilename}-${getRequestTodayPHT()}.csv`}
        exportColumns={exportColumns}
        sortRaw={params.sort ?? null}
      />
    </div>
  )
}
