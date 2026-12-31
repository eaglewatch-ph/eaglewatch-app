import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks, selectInChunks } from '@/lib/supabase/chunked-in'
import { requireSaOrAdminPage } from '@/lib/auth'
import { isUirInOwnRowScope, ownScopeOfPage } from '@/lib/uir/row-scope'
import { BULK_CAP } from '@/lib/uir/bulk'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import type { CoverageWindow } from '@/lib/coverage-windows-core'
import { coveredReadGroups, mergeCoveredShortfall, mergeShortfallByDay } from '@/lib/uir/coverage-scope'
import { hasSuperAdminRole } from '@/lib/roles'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import type { ReactNode } from 'react'
import UirTabBar from '@/components/nav/UirTabBar'
import UirApprovalClient from '../UirApprovalClient'
import { loadMcdoChips } from '@/lib/mcdo-form/chip-data'
import { loadMcdoCard } from '@/lib/mcdo-form/card-data'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { parseUirQueueParams, phtDayStart, phtDayEnd, resolveUirSqlOrder, noUirWindow, parseNoUirDay, type NoUirDayRow, type NoUirShortfallRow, type UirStatus } from '@/lib/uir/queue-filters'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { resolveClientUirScopeChecked, uirClientRpcParams } from '@/lib/uir/scope'
import { loadSectionUirRequirement, loadViewerFullScope } from '@/lib/uir/shortfall-scope'
import { storeDetachmentIdsWithin, isHeadSelfPick, loadPickedSaSites, loadPickedSiteNarrowing } from '@/lib/uir/store-detachments'
import { loadDeviationsLinkAccess } from '@/lib/uir/deviations-link-loader'
import { uirScopeSubtitle, type UirSectionDef } from '@/lib/uir/sections'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { phtNowLocal } from '@/lib/datetime/pht'
import { reviewHint } from '@/lib/ai-grammar/review-hint'
import { listUirAiPendingIds } from '@/lib/ai-grammar/pending'

/**
 * The UIR approval queue for ONE client. Rendered by each client section's
 * route (`…/uir` for McDonald's, `…/planet-sports/uir` for Planet Sports);
 * `section` supplies the client hard scope and the tab hrefs, `tabBar` the
 * client's own top navigation.
 */
export default async function UirQueueSection({
  searchParams,
  section,
  tabBar,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
  section: UirSectionDef
  tabBar: ReactNode
}) {
  const sp = new URLSearchParams(
    Object.entries(await searchParams).flatMap(([k, v]) =>
      v == null ? [] : Array.isArray(v) ? v.map((x) => [k, x] as [string, string]) : [[k, v] as [string, string]],
    ),
  )
  const params = parseUirQueueParams(sp)
  const access = await requireSaOrAdminPage()
  const isSuperAdmin = hasSuperAdminRole(access.roles)
  const supabase = await createClient()

  // Classification axis, computed once here and threaded down. requireSaOrAdminPage()
  // admits plain SAs, who hold no classifications — mirror requireSectionEdit's own
  // "non-admins pass through" rule or they'd wrongly lose their controls. Key is
  // 'reports-sa' because that is what every UIR server action actually gates on
  // (uir/actions.ts, uir/share-actions.ts).
  // Read in parallel with the access lookup (reviewHint fans out its own three reads).
  const [adminAccess, aiReviewHint] = await Promise.all([getAdminAccess(), reviewHint('uir_review')])
  const canEdit = !adminAccess?.isAdmin || canEditSection(adminAccess, 'reports-sa')

  // Every UIR surface is client-scoped: this section's queries are hard-bound
  // to `section.clientName`, so another client's UIRs / SAs / stores can never
  // leak in. Each client tab bar owns its own copy of this section.
  const scopeRes = await resolveClientUirScopeChecked(supabase, access, section.clientName)
  // Fail CLOSED: a failed lookup must not become "no client restriction". Throwing reaches the reports error boundary,
  // the same place a failed chunked read on this page already lands.
  if (!scopeRes.ok) throw new Error('UIR client scope unavailable')
  const { clientId, clientStoreIdsAll, clientDetachmentIdsAll, storeIds, detachmentIds } = scopeRes.scope

  // Fetch SA assignments for the filter dropdown — this client's stores only.
  // Chunked: the admin branch filters on every store of the client (115 McDo
  // today, and one per new store thereafter), which inlines ~4KB of UUIDs into the
  // request URL. Under the truncation threshold for now, but it grows in exactly
  // the direction that breaks, and a truncated filter here silently drops SAs from
  // the dropdown rather than erroring.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buildSaQuery = (): any => (supabase as any)
    .from('sa_store_assignments')
    .select('sa_id, store_id, employees!sa_id(id, full_name)')

  const saScopeStoreIds = access.isAdmin ? clientStoreIdsAll : storeIds
  type SaAssignmentRow = { sa_id: string; store_id: string; employees: unknown }
  const saData: SaAssignmentRow[] = saScopeStoreIds.length === 0
    ? []
    : await selectAllInChunks<SaAssignmentRow>(saScopeStoreIds, (chunk) =>
        buildSaQuery().in('store_id', chunk))

  const saMap = new Map<string, { id: string; name: string; storeIds: string[]; detachmentIds: string[] }>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const row of ((saData ?? []) as any[])) {
    const saId = row.sa_id as string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saName = (row.employees as any)?.full_name ?? 'Unknown SA'
    if (!saMap.has(saId)) saMap.set(saId, { id: saId, name: saName, storeIds: [], detachmentIds: [] })
    saMap.get(saId)!.storeIds.push(row.store_id as string)
  }

  // Detachments per SA — restricted to this client so SAs who only manage another
  // client's detachments don't appear in the dropdown.
  // `clientDetachmentIdsAll` is every detachment of the client (223 for
  // McDonald's) — chunk the filter, or Vercel truncates the query string and the
  // SA dropdown silently loses whoever sits past the cut. (An empty id list
  // short-circuits to `[]`, as the old zero-UUID sentinel branch forced.)
  const saDetachmentsData = await selectAllInChunks<{ detachment_id: string; employee_id: string }>(
    clientDetachmentIdsAll,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, employee_id')
      .eq('position', 'Security Assistant')
      .in('detachment_id', chunk),
  )
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const row of ((saDetachmentsData ?? []) as any[])) {
    const saId = row.employee_id as string
    const detId = row.detachment_id as string
    // Add the SA to the dropdown even if they had no sa_store_assignments
    // row (some SAs are only registered via detachment_supervisors).
    if (!saMap.has(saId)) {
      // Look up their name lazily — fetch all needed in one shot below.
      saMap.set(saId, { id: saId, name: '', storeIds: [], detachmentIds: [] })
    }
    const entry = saMap.get(saId)
    if (entry && detId) entry.detachmentIds.push(detId)
  }

  // #2575: a head SA with no assignment of their own here would be dropped below (zero in-client sites) and so have no "mine" option. Keyed on
  // headClientIds, not the section's client (Other Clients has clientId null, see isHeadSelfPick). Name resolved with the blank names just below.
  const viewerId = access.employeeId
  const addViewer = !!viewerId && isHeadSelfPick(access, viewerId) && (storeIds.length > 0 || detachmentIds.length > 0)
  if (addViewer && !saMap.has(viewerId)) saMap.set(viewerId, { id: viewerId, name: '', storeIds: [], detachmentIds: [] })

  // Resolve any blank names for SAs that came in via detachment_supervisors
  // alone (no sa_store_assignments → name was never set).
  const blankSaIds = Array.from(saMap.values()).filter((s) => !s.name).map((s) => s.id)
  if (blankSaIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: empNames } = await (supabase as any)
      .from('employees').select('id, full_name').in('id', blankSaIds)
    for (const e of ((empNames ?? []) as Array<{ id: string; full_name: string | null }>)) {
      const entry = saMap.get(e.id)
      if (entry) entry.name = e.full_name ?? 'Unknown SA'
    }
  }

  // Drop any SA who ended up with zero in-client store + zero in-client detachment.
  // (Defensive — shouldn't happen with the queries above but keeps the
  // dropdown clean.)
  const sas = Array.from(saMap.values()).filter((s) => s.storeIds.length > 0 || s.detachmentIds.length > 0 || (addViewer && s.id === viewerId))

  const storeToSaName: Record<string, string> = {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const row of ((saData ?? []) as any[])) {
    const storeId = row.store_id as string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saName = (row.employees as any)?.full_name ?? ''
    if (saName && !storeToSaName[storeId]) storeToSaName[storeId] = saName
  }

  // Canonical Security Assistant per detachment — this client's detachments only.
  // Chunked for the same reason as the SA-dropdown query above.
  const dsData = await selectAllInChunks<{ detachment_id: string; employees: { full_name: string | null } | null }>(
    clientDetachmentIdsAll,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, employees:employees!inner(full_name)')
      .eq('position', 'Security Assistant')
      .in('detachment_id', chunk),
  )
  const detachmentToSaName: Record<string, string> = {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const row of ((dsData ?? []) as any[])) {
    const detId = row.detachment_id as string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saName = (row.employees as any)?.full_name ?? ''
    if (saName && !detachmentToSaName[detId]) detachmentToSaName[detId] = saName
  }

  const manilaToday = getRequestTodayPHT()
  // Does ANY client of this section require UIRs? (Unscoped: a fact about the section, not the viewer's sites.) No required client: no calendar, a section note.
  const sectionRequirement = await loadSectionUirRequirement(supabase, section)

  // Stores dropdown — this client's stores only, intersected with viewer scope.
  // Admin sees the full client store list; SA sees only their own.
  // Chunked: a head SA's `storeIds` spans the whole headed client (115 for McDonald's),
  // like the admin list — one `.in()` of that many uuids overruns the URL and silently
  // drops stores from the dropdown. selectAllInChunks pages + throws on a failed chunk.
  const storeNameIds = access.isAdmin ? clientStoreIdsAll : storeIds
  const storeNameRows = clientStoreIdsAll.length === 0 || storeNameIds.length === 0
    ? []
    : await selectAllInChunks<{ id: string; name: string }>(storeNameIds, (chunk) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('stores').select('id, name').in('id', chunk))
  const stores = storeNameRows
    .map((s) => ({ id: s.id, name: s.name }))
    .sort((a, b) => a.name.localeCompare(b.name))

  // Narrow scope by the SA dropdown (sas already carry storeIds + detachmentIds).
  const saSel = params.saId ? sas.find((s) => s.id === params.saId) : null
  // A head SA picking THEMSELF keeps the head client's sites: `storeIds` / `detachmentIds` are already own ∪ head (lib/auth.ts), but the `sas` list only knows own assignments.
  const headSelf = isHeadSelfPick(access, params.saId)
  const saStoreIds = saSel && !headSelf
    ? storeIds.filter((id) => saSel.storeIds.includes(id))
    : storeIds
  // The picked SA's sites across ALL clients (supervised detachments + the parents of assigned stores, #2845), read once and shared by the own scope, the covered
  // extras and the shortfall scope below: the list and the No-UIR shortfall/calendar must agree on which sites the SA holds.
  let pickedSitesRead: ReturnType<typeof loadPickedSaSites> | null = null
  const pickedSaSites = () => (pickedSitesRead ??= loadPickedSaSites(supabase, saSel!.id))
  // A row with a detachment is judged by that detachment alone (migration G), so the filtered SA's detachment scope is the detachments the SA supervises
  // PLUS the detachment of each store the SA is assigned to (as lib/auth.ts folds them for access.detachmentIds), within this viewer's scope. The assigned
  // stores are the SA's own, not only those in the viewer's store list (a site the viewer holds and the SA reaches through another store still counts).
  // The head arm: a head SA picking themself gets every detachment of the headed client in their scope, not only the supervised ones.
  // A failed read must not take the queue down: fall back to the SA's supervised detachments (the dropdown's own data); the shortfall fails on the same read.
  let pickedDetIds: Set<string> | null = null
  if (saSel && !headSelf) {
    try { pickedDetIds = new Set((await pickedSaSites()).detachmentIds) } catch (error) {
      console.error('[uir-queue] picked SA sites read failed', { error })
      pickedDetIds = new Set(saSel.detachmentIds)
    }
  }
  const saDetIds = pickedDetIds
    ? Array.from(new Set([
        ...detachmentIds.filter((id) => saSel!.detachmentIds.includes(id) || pickedDetIds.has(id)),
        ...(await storeDetachmentIdsWithin(supabase, saStoreIds, detachmentIds)),
      ]))
    : detachmentIds
  // The store dropdown narrows every read below (list, counts, AI set, shortfall) to that one site. A failed read throws, like the scope above.
  const sitePick = await loadPickedSiteNarrowing(supabase, params.storeId)
  const effStoreIds = sitePick.stores(saStoreIds)
  const effDetIds = sitePick.detachments(saDetIds)

  // Covered sites (READ only): a covering SA's UIR reads are admitted by the coverage arm of "guard_uirs: read scoped"
  // (20261201100200), which also applies the per-row date window. The list/count RPCs are SECURITY INVOKER, so adding the
  // covered detachments of THIS client to their scope returns exactly the rows RLS lets the viewer read; each such row is
  // flagged view_only below and carries no controls. The AI filter reads the covered sites too (view-only; the No-UIR shortfall builds its own scope below);
  // only bulk "select all matching" and the own count stay on effDetIds. A failed coverage read degrades to the own list (logged by the loader).
  let listDetIds = effDetIds
  let hasCovered = false
  // The covered detachments of this client (not already own): the AI filter reads them too.
  let coveredIds: string[] = []
  // Every window of the viewer, whatever client: the No-UIR shortfall reads covered sites of any client (its client params pick the rows).
  let allCovWindows: CoverageWindow[] = []
  if (!access.isAdmin) {
    // Unbounded on purpose: the sections filter on created/approved/rejected dates while the policy's coverage arm tests incident_date,
    // so the picked period cannot narrow the windows without dropping a covered site whose row was filed or decided later (#2172).
    const cov = await loadViewerCoverageWindows(supabase, access.userId)
    if (cov.ok) {
      allCovWindows = cov.windows
      const inClient = new Set(clientDetachmentIdsAll)
      const own = new Set(effDetIds)
      const extra = sitePick.detachments(Array.from(new Set(cov.windows.map((w) => w.detachmentId)))
        .filter((id) => inClient.has(id) && !own.has(id) && (!saSel || (pickedDetIds ?? new Set(saSel.detachmentIds)).has(id))))
      if (extra.length) { listDetIds = [...effDetIds, ...extra]; hasCovered = true; coveredIds = extra }
    }
  }

  // "AI suggestions" filter (Pending section only): the WHOLE-section id set (own + covered sites), computed server-side while the chip is on
  // and the viewer may review (never from the client's say-so alone). null = filter off. A failure is not an empty
  // list: the section shows unfiltered with a notice (aiFilterUnavailable).
  const aiFilter = params.ai && aiReviewHint
  let aiFilterUnavailable = false
  let aiIds: string[] | null = null
  if (aiFilter) {
    // Covered sites too (view-only rows): the candidate scope adds them and the read admits only those detachments (RLS bounds the dates).
    const set = await listUirAiPendingIds({ storeIds: effStoreIds, detachmentIds: listDetIds, ...(coveredIds.length > 0 && { coveredDetachmentIds: coveredIds }) })
    if (set.ok) aiIds = set.ids
    else aiFilterUnavailable = true
  }

  // The picked post by name also when no `stores` option carries its id (many posts have no stores row). Only a post the viewer reads is named.
  const picked = params.storeId
  if (picked && !stores.some((s) => s.id === picked) && (detachmentIds.includes(picked) || listDetIds.includes(picked))) {
    const { data: post, error: postError } = await supabase.from('detachments').select('id, name').eq('id', picked)
    if (postError) console.error('[uir-queue] picked post name read failed', { error: postError })
    else if (post?.[0]) stores.push({ id: picked, name: post[0].name })
  }

  /** One page of a section; `detIds` is the detachment scope (own + covered for the list, own only for the own-scope count). */
  const callSection = (status: UirStatus, p: number, size: number, ids: string[] | undefined, detIds: string[]) => {
    const order = resolveUirSqlOrder(status, params.sort, params.dir)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (supabase as any).rpc('uir_queue_section', {
      p_store_ids: effStoreIds,
      p_detachment_ids: detIds,
      p_status: status,
      p_store_id: null,
      p_guard: params.guard || null,
      p_from: params.from ? phtDayStart(params.from) : null,
      p_to: params.to ? phtDayEnd(params.to) : null,
      p_order_col: order.col,
      p_order_asc: order.ascending,
      p_page: p,
      p_page_size: size,
      ...(ids ? { p_only_ids: ids } : {}),
    })
  }

  /** `onlyIds` (Pending only, from the caller) rides on p_only_ids, which the RPC ANDs with the scope. */
  async function fetchSection(status: UirStatus, page: number, onlyIds?: string[]) {
    // No matches: an empty section WITHOUT an RPC call (an empty uuid[] would also be a valid "match nothing").
    if (onlyIds && onlyIds.length === 0) return { data: [] as unknown[], count: 0 }
    const callPage = (p: number, size: number, ids?: string[]) => callSection(status, p, size, ids, listDetIds)
    const load = async (ids?: string[]) => {
      const { data, error } = await callPage(page, params.pageSize, ids)
      if (error) return { error }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rows = (data ?? []) as any[]
      let count = rows.length > 0 ? Number(rows[0].total_count) : 0
      // total_count rides on the returned rows (window count), so an out-of-range
      // page (e.g. filtering while deep-paged) yields no rows → no count. Re-read
      // the window count from page 1 (same filters) so tab badges + pagination
      // stay accurate. PostgREST's old count:'exact' header gave this for free.
      if (rows.length === 0 && page > 1) {
        const { data: firstPage, error: firstErr } = await callPage(1, 1, ids)
        if (firstErr) return { error: firstErr }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const fp = (firstPage ?? []) as any[]
        count = fp.length > 0 ? Number(fp[0].total_count) : 0
      }
      return { data: rows, count }
    }
    const res = await load(onlyIds)
    if ('error' in res) {
      // h19: inspect .error. With an id filter this is most likely an older DB signature (migration not applied) or a
      // stale schema cache: re-run UNFILTERED and say so — an empty Pending section would claim "nothing to review".
      // Without the filter the failure keeps the section's historical behaviour (an empty read).
      if (onlyIds) {
        console.error('[uir-queue] filtered section failed', { error: res.error })
        aiFilterUnavailable = true
        const plain = await load(undefined)
        return 'error' in plain ? { data: [] as unknown[], count: 0 } : plain
      }
      return { data: [] as unknown[], count: 0 }
    }
    return res
  }

  // Own-scope row count of a section (#2171): the same filters over the viewer's OWN detachments, for the bulk bar's "Select all N
  // matching" (the list total also counts covered, view-only rows that can never be selected). The RPC ORs the store and detachment
  // arrays, so its total still counts a covered-detachment row filed from an own store: the same page-and-filter rule as
  // getUirSectionIds (ownScopeOfPage) takes it out, so this count and that action's total agree. null = no covered sites are listed
  // (the list total already is the own total) or the read failed (the label then falls back to the list total, logged).
  async function fetchOwnCount(status: UirStatus, onlyIds?: string[]): Promise<number | null> {
    if (!hasCovered) return null
    if (onlyIds && onlyIds.length === 0) return 0
    const { data, error } = await callSection(status, 1, BULK_CAP, onlyIds, effDetIds)
    if (error) {
      console.error('[uir-queue] own-scope count failed', { error })
      return null
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = (data ?? []) as any[]
    return ownScopeOfPage(access, rows, rows.length > 0 ? Number(rows[0].total_count) : 0).total
  }

  // "Guards with no UIR" window: this month up to yesterday unless a period is picked (see noUirWindow). Known before the
  // section queries so the shortfall read joins the same Promise.all. The page-wide "All" period is unchanged for the lists.
  // Hour from the same server instant as manilaToday: before 08:00 Manila yesterday's night shift is still open, so the window ends a day earlier.
  const shortWindow = noUirWindow(params.from, params.to, manilaToday, Number(phtNowLocal(getRequestNow()).slice(11, 13)))
  // One row per lacking guard, aggregated in SQL (a per-day RPC overran PostgREST's 1000-row cap). Wrapped so a failure
  // resolves to { error: true } and can never reject the four queue sections beside it (h19); the invalid / not-yet-
  // countable windows resolve empty without a call. Paged on guard_id (unique per row, h17) in case guards exceed 1000.
  // Covered sites (view-only): one extra read per DISJOINT date segment, over the covered detachments only (no store arm) and only the
  // days each window covers, minus each window's final day (its night-shift UIRs fall past the window, hidden by RLS: never a confirmed
  // miss, R1-B3); a guard's segments are summed, and a guard already listed from the own scope keeps the own row. Any failed read flags the whole list.
  //
  // The RPCs admit rows by the VIEWER's scope alone (the app row-scope rule, lib/uir/row-scope.ts: `detachment_id = any(dets) or (detachment_id is null
  // and store_id = any(stores))`) and filter the section's client separately (p_client_id / p_exclude_client_ids, on the row's resolved client). So the
  // arrays are the viewer's FULL scope across clients, never intersected with the section: a guard of this client on duty at the viewer's detachment of
  // another client still counts here (R3-F1), and a covered detachment of another client is read too (R3-B1). The own read passes the own stores and
  // detachments whether or not covered sites are listed (#2278). Shortfall-only variables below: the lists, counts, AI filter and bulk select keep effStoreIds / effDetIds.
  const clientParams = uirClientRpcParams(scopeRes.scope)
  const readShortfall = (storeIds: string[], detIds: string[], from: string, to: string) => fetchAllRows<NoUirShortfallRow>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    () => (supabase as any).rpc('uir_shortfall_by_guard', {
      p_store_ids: storeIds,
      p_detachment_ids: detIds,
      p_from: from,
      p_to: to,
      p_store_id: null,
      ...clientParams,
    }),
    1000,
    { tiebreak: 'guard_id' },
  )
  /**
   * The shortfall scope: the viewer's full scope (admin: every site), narrowed to the SA picked in the dropdown across ALL clients (the `sas` entries only
   * hold this client's sites). Reads of the picked SA's assignments are checked: a failure fails the shortfall read, never "no restriction" (h19).
   */
  const resolveShortScope = async () => {
    const full = await loadViewerFullScope(supabase, access)
    if (!full.ok) throw new Error('shortfall scope unavailable')
    let storeIds = full.storeIds
    let detIds = full.detachmentIds
    let covered: string[] = []
    if (!access.isAdmin) {
      const own = new Set(full.detachmentIds)
      covered = Array.from(new Set(allCovWindows.map((w) => w.detachmentId))).filter((id) => !own.has(id))
    }
    if (saSel && !headSelf) {
      const picked = await pickedSaSites()
      const pStores = new Set(picked.storeIds)
      // The picked SA's detachments include the parents of their assigned stores; each arm is intersected with its OWN pool (the viewer's, then the covered sites).
      const pDets = new Set(picked.detachmentIds)
      storeIds = storeIds.filter((id) => pStores.has(id))
      detIds = detIds.filter((id) => pDets.has(id))
      covered = covered.filter((id) => pDets.has(id))
    } else if (saSel && headSelf) {
      // A head SA picking themself keeps the own + headed scope, but a covered site only counts where they hold an assignment (as the list does).
      covered = covered.filter((id) => saSel.detachmentIds.includes(id))
    }
    return { storeIds: sitePick.stores(storeIds), detIds: sitePick.detachments(detIds), covered: sitePick.detachments(covered) }
  }
  // The team calendar (`nuview=calendar`) and the day pick (`nuday`) ride the SAME scope, covered segments and own-over-covered precedence as
  // the list. Ownership is decided ONCE, over the FULL window: `ownGuardIds` = the guards the own read lists. A covered by-day read excludes
  // them in SQL; a covered day list drops them here, so a guard short Monday at an own site and Tuesday at a covered site is never re-added from
  // the covered Tuesday, and picking a day never changes the card or `shortfalls`. By-day reads are days (<= 366 rows), under the 1000-row cap.
  const noUirCalendar = sp.get('nuview') === 'calendar'
  const noUirDay = parseNoUirDay(sp.get('nuday') ?? undefined, shortWindow)
  const readShortfallByDay = async (storeIds: string[], detIds: string[], from: string, to: string, excludeGuardIds?: string[]) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('uir_shortfall_by_day', {
      p_store_ids: storeIds,
      p_detachment_ids: detIds,
      p_from: from,
      p_to: to,
      p_store_id: null,
      ...(excludeGuardIds ? { p_exclude_guard_ids: excludeGuardIds } : {}),
      ...clientParams,
    })
    if (error) throw error
    return (data ?? []) as NoUirDayRow[]
  }
  type ShortfallRes = {
    rows: NoUirShortfallRow[]; error: boolean
    byDay: { rows: NoUirDayRow[]; error: boolean } | null
    day: { day: string; rows: NoUirShortfallRow[]; error: boolean } | null
  }
  const shortfallFailed = (): ShortfallRes => ({
    rows: [], error: true,
    byDay: noUirCalendar ? { rows: [], error: true } : null,
    day: noUirDay ? { day: noUirDay, rows: [], error: true } : null,
  })
  const readShortfalls = async (): Promise<ShortfallRes> => {
    if (shortWindow.invalid || shortWindow.empty) {
      return { rows: [], error: false, byDay: noUirCalendar ? { rows: [], error: false } : null, day: null }
    }
    let own: NoUirShortfallRow[]
    let covered: NoUirShortfallRow[][]
    let short: Awaited<ReturnType<typeof resolveShortScope>>
    try {
      short = await resolveShortScope()
      ;[own, ...covered] = await Promise.all([
        readShortfall(short.storeIds, short.detIds, shortWindow.from, shortWindow.to),
        ...coveredReadGroups(allCovWindows, short.covered, shortWindow.from, shortWindow.to)
          .map((g) => readShortfall([], g.detachmentIds, g.from, g.to)),
      ])
    } catch (error) {
      console.error('[uir-queue] no-UIR shortfall failed', { error })
      return shortfallFailed()
    }
    const ownGuardIds = own.map((r) => r.guard_id)
    const seen = new Set(ownGuardIds)
    // Each covered read saw different days: sum a guard's partial aggregates, then drop the guards already listed as own.
    const rows = [...own, ...mergeCoveredShortfall(covered).filter((r) => !seen.has(r.guard_id))]

    const byDayP = noUirCalendar
      ? Promise.all([
          readShortfallByDay(short.storeIds, short.detIds, shortWindow.from, shortWindow.to),
          ...coveredReadGroups(allCovWindows, short.covered, shortWindow.from, shortWindow.to)
            .map((g) => readShortfallByDay([], g.detachmentIds, g.from, g.to, ownGuardIds)),
        ]).then(
          (results) => ({ rows: mergeShortfallByDay(results), error: false }),
          (error) => { console.error('[uir-queue] no-UIR by-day failed', { error }); return { rows: [] as NoUirDayRow[], error: true } },
        )
      : Promise.resolve(null)
    const dayP = noUirDay
      ? Promise.all([
          readShortfall(short.storeIds, short.detIds, noUirDay, noUirDay),
          ...coveredReadGroups(allCovWindows, short.covered, noUirDay, noUirDay)
            .map((g) => readShortfall([], g.detachmentIds, g.from, g.to)),
        ]).then(
          ([dayOwn, ...dayCovered]) => ({
            day: noUirDay,
            rows: [...dayOwn, ...mergeCoveredShortfall(dayCovered).filter((r) => !seen.has(r.guard_id))],
            error: false,
          }),
          (error) => { console.error('[uir-queue] no-UIR day list failed', { error }); return { day: noUirDay, rows: [] as NoUirShortfallRow[], error: true } },
        )
      : Promise.resolve(null)
    const [byDay, day] = await Promise.all([byDayP, dayP])
    return { rows, error: false, byDay, day }
  }
  const shortfallPromise: Promise<ShortfallRes> = readShortfalls()

  const [pendingRes, forRevisionRes, rejectedRes, approvedRes, totalRes, shortfallRes, ownPending, ownRevision, ownRejected, ownApproved] = await Promise.all([
    fetchSection('pending', params.pages.pending, aiIds ?? undefined),
    fetchSection('for_revision', params.pages.for_revision),
    fetchSection('rejected', params.pages.rejected),
    // Approved: full paginated section (restored to the queue alongside a link
    // to the richer /uir/approved analytics page). uir_queue_section filters
    // approved by approved_at within the period — same window the old
    // count-only tally used, so the section count matches the Approved card.
    fetchSection('approved', params.pages.approved),
    // Total UIR (in period) — incident-date window, scope only, all statuses
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('uir_scope_count', {
      p_store_ids: effStoreIds,
      p_detachment_ids: listDetIds,
      p_status: null,
      p_store_id: null,
      p_from: params.from ? phtDayStart(params.from) : null,
      p_to: params.to ? phtDayEnd(params.to) : null,
      p_date_col: 'incident_date',
    }),
    // Shortfall (No-UIR drill-down): scope + duty-day window, one row per guard with a lacking (< 2 UIR) day
    shortfallPromise,
    // Own-scope counts for "Select all N matching" (null when no covered site is listed)
    fetchOwnCount('pending', aiIds ?? undefined),
    fetchOwnCount('for_revision'),
    fetchOwnCount('rejected'),
    fetchOwnCount('approved'),
  ])
  // A section whose own count failed is simply absent: its bar falls back to the list total.
  const ownCounts = hasCovered
    ? {
        ...(ownPending !== null && { pending: ownPending }),
        ...(ownRevision !== null && { for_revision: ownRevision }),
        ...(ownRejected !== null && { rejected: ownRejected }),
        ...(ownApproved !== null && { approved: ownApproved }),
      }
    : undefined

  type UirRow = {
    id: string; uir_ref: string | null; incident_date: string; created_at: string; filed_at: string | null
    incident_type: string | null; risk_category: string | null; review_status: string
    store_id: string | null; store_name: string | null
    detachment_id: string | null; detachment_name: string | null
    guard_id: string; guard_name: string | null
    reviewed_at: string | null; reviewer_id: string | null; reviewer_notes: string | null
    approved_at: string | null; approved_by: string | null
    rejected_at: string | null; rejected_by: string | null
    rejection_reason: string | null; revised_at: string | null
    /** Readable only through a coverage window: no select box, no review controls. */
    view_only: boolean
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function mapRows(data: any[]): UirRow[] {
    return (data ?? []).map((u) => ({
      id: u.id, uir_ref: u.uir_ref, incident_date: u.incident_date, created_at: u.created_at, filed_at: u.filed_at ?? null,
      incident_type: u.incident_type, risk_category: u.risk_category, review_status: u.review_status,
      store_id: u.store_id, store_name: u.store_name ?? null,
      detachment_id: u.detachment_id, detachment_name: u.detachment_name ?? null,
      guard_id: u.guard_id, guard_name: u.guard_name ?? null,
      reviewed_at: u.reviewed_at ?? null, reviewer_id: u.reviewer_id ?? null, reviewer_notes: u.reviewer_notes ?? null,
      approved_at: u.approved_at ?? null, approved_by: u.approved_by ?? null,
      rejected_at: u.rejected_at ?? null, rejected_by: u.rejected_by ?? null,
      rejection_reason: u.rejection_reason ?? null, revised_at: u.revised_at ?? null,
      view_only: !access.isAdmin && !isUirInOwnRowScope(access, u.store_id, u.detachment_id),
    }))
  }
  const pendingRows = mapRows(pendingRes.data)
  const forRevisionRows = mapRows(forRevisionRes.data)
  const rejectedRows = mapRows(rejectedRes.data)
  const approvedRows = mapRows(approvedRes.data)

  // McDo send state for the approved rows (McDonald's section only; scoped by the caller's own session).
  const mcdoChips = section.key === 'mcdonalds' ? await loadMcdoChips(supabase, approvedRows.map((r) => r.id)) : {}
  // "Sent to McDo" card: the progress page's own numbers for this viewer (null hides the card).
  const mcdoCard = section.key === 'mcdonalds' ? await loadMcdoCard(access) : null

  // "Link live" chips — one batched read over just the visible rows' UIR ids.
  // uir_share_tokens is admin-RLS-only, so read via the service-role client;
  // scoped to ids the RPC already returned to this user (no leak). Does NOT
  // touch the uir_queue_section RPC (kept isolated per Phase 5).
  const visibleUirIds = Array.from(new Set(
    [...pendingRows, ...forRevisionRows, ...rejectedRows, ...approvedRows].map((r) => r.id),
  ))
  let liveShareIds: string[] = []
  if (visibleUirIds.length > 0) {
    const adminSb = createAdminClient()
    const nowIso = new Date().toISOString()
    const liveTok = await selectInChunks<{ uir_id: string }>(visibleUirIds, (chunk) =>
      (adminSb as any)
        .from('uir_share_tokens')
        .select('uir_id')
        .in('uir_id', chunk)
        .is('revoked_at', null)
        .gt('expires_at', nowIso),
    )
    liveShareIds = Array.from(new Set(liveTok.map((t) => t.uir_id)))
  }

  // Resolve reviewer/rejecter names only for the returned rows (small set).
  // Include pendingRows.reviewer_id so revised-then-resubmitted rows retain
  // the previous reviewer's name (a UIR sent back for revision returns to
  // pending while keeping its reviewer_id).
  const actorIds = Array.from(new Set([
    ...pendingRows.map((r) => r.reviewer_id),
    ...forRevisionRows.map((r) => r.reviewer_id),
    ...rejectedRows.map((r) => r.rejected_by),
    ...approvedRows.map((r) => r.approved_by),
  ].filter((x): x is string => !!x)))
  const nameByUserId = new Map<string, string>()
  if (actorIds.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: emp } = await (supabase as any).from('employees').select('user_id, full_name').in('user_id', actorIds)
    for (const e of (emp ?? [])) if (e.user_id) nameByUserId.set(e.user_id, e.full_name ?? '')
  }
  const withNames = (rows: UirRow[]) => rows.map((r) => ({
    ...r,
    reviewer_name: r.reviewer_id ? (nameByUserId.get(r.reviewer_id) ?? null) : null,
    approved_by_name: r.approved_by ? (nameByUserId.get(r.approved_by) ?? null) : null,
    rejected_by_name: r.rejected_by ? (nameByUserId.get(r.rejected_by) ?? null) : null,
  }))

  const counts = {
    pending: pendingRes.count ?? 0,
    for_revision: forRevisionRes.count ?? 0,
    rejected: rejectedRes.count ?? 0,
    approved: approvedRes.count ?? 0,
    total: Number(totalRes.data) || 0,
  }

  // Shortfall guards for the No-UIR card + modal. Scope (the viewer's sites, SA-narrowed) and the section's client
  // went into the RPC; the SA / store filters already narrowed them, so the client has nothing left to re-filter.
  const shortfalls = shortfallRes.rows
  const shortfallError = shortfallRes.error
  const shortfallByDay = shortfallRes.byDay
  const dayShortfalls = shortfallRes.day

  // Names for the modal: guards and each guard's last detachment (≤ a few hundred ids → chunked, h12).
  // The picked day's list needs the same names and Deviations access, so its rows join the lookups.
  const namedShortfalls = [...shortfalls, ...(dayShortfalls?.rows ?? [])]
  const shortfallGuardIds = Array.from(new Set(namedShortfalls.map((s) => s.guard_id))).filter(Boolean)
  const shortfallDetachmentIds = Array.from(new Set(namedShortfalls.map((s) => s.last_detachment_id))).filter((x): x is string => !!x)

  // Which listed guards the viewer may open on the Deviations page (its gate is stricter than this queue's scope): plain props, the
  // modal decides per row between "See days" and "See UIRs".
  const [deviationsAccess, guardNameRows, detNameRows] = await Promise.all([
    loadDeviationsLinkAccess(
      supabase, access.userId, access.roles,
      namedShortfalls.map((s) => ({ guardId: s.guard_id, homeDetachmentId: s.home_detachment_id ?? null })),
      shortWindow.invalid || shortWindow.empty ? undefined : { from: shortWindow.from, to: shortWindow.to },
    ),
    selectAllInChunks<{ id: string; full_name: string | null }>(shortfallGuardIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('employees').select('id, full_name').in('id', chunk)),
    selectAllInChunks<{ id: string; name: string | null }>(shortfallDetachmentIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachments').select('id, name').in('id', chunk)),
  ])
  const guardNamesById: Record<string, string> = {}
  for (const r of guardNameRows) guardNamesById[r.id] = r.full_name ?? 'Unknown'
  const detachmentNamesById: Record<string, string> = {}
  for (const r of detNameRows) detachmentNamesById[r.id] = r.name ?? ''

  return (
    <div className="flex flex-col min-h-dvh">
      {tabBar}
      {/* The queue is the UIR section root; without this bar it was the one page with no
          link to Approved / Compliance / Statistics. */}
      <UirTabBar isAdmin={access.isAdmin} section={section} clientId={clientId} />
      <div className="flex-1">
        <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
          <div>
            <h1 className="text-2xl font-bold text-gray-900">{section.label} — UIR Approval Queue</h1>
            <p className="text-sm text-gray-500 mt-0.5">
              {uirScopeSubtitle(section, access.isAdmin, storeIds.length)}
            </p>
          </div>
          <UirApprovalClient
            pending={withNames(pendingRows)}
            forRevision={withNames(forRevisionRows)}
            rejected={withNames(rejectedRows)}
            approved={withNames(approvedRows)}
            counts={counts}
            ownCounts={ownCounts}
            pageSize={params.pageSize}
            pages={params.pages}
            filters={{ from: params.from ?? '', to: params.to ?? '', storeId: params.storeId ?? '', saId: params.saId ?? '', guard: params.guard }}
            sort={{ key: params.sort ?? null, dir: params.dir }}
            shortfalls={shortfalls}
            shortfallError={shortfallError}
            uirsRequired={sectionRequirement.required.length > 0}
            shortfallByDay={shortfallByDay}
            dayShortfalls={dayShortfalls}
            shortWindow={shortWindow}
            guardNamesById={guardNamesById}
            detachmentNamesById={detachmentNamesById}
            deviationsAccess={deviationsAccess}
            isAdmin={access.isAdmin}
            isSuperAdmin={isSuperAdmin}
            canEdit={canEdit}
            aiReviewHint={aiReviewHint}
            aiFilter={aiFilter}
            aiFilterUnavailable={aiFilterUnavailable}
            mcdoChips={mcdoChips}
            mcdoCard={mcdoCard}
            sas={sas}
            stores={stores}
            storeToSaName={storeToSaName}
            detachmentToSaName={detachmentToSaName}
            liveShareIds={liveShareIds}
            sectionKey={section.key}
            today={getRequestTodayPHT()}
          />
        </div>
      </div>
    </div>
  )
}
