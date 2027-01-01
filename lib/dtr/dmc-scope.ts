// lib/dtr/dmc-scope.ts
//
// WHO SEES WHICH DETACHMENTS on a client's DTR (DMC) pivot page — one rule,
// read by BOTH the page (securityassistant/{mcdonalds,planet-sports}/dtr/page.tsx)
// and the raw-entries CSV export next to it, so the file can never cover a
// different set of stores than the screen did. Same pattern as
// lib/detachments/remediation-loader.ts (page + export + digest share a loader).
//
// The rule (moved here verbatim from the pages):
//   * isAdminTier       — the admin tier, isAdminRole (matches the server write gates; the
//                         name is historical — the field is read by the DTR pages and tests).
//   * isScopedSA        — an 'sa' WITHOUT the admin tier: auto-limited to their own
//                         detachment_supervisors detachments, whatever `sa=` says.
//   * isHeadOfClient    — an 'sa' (not admin tier) who heads THIS client (head SA, see
//                         lib/sa-scope/head.ts): not scoped, sees the whole client.
//   * isScopedSupervisor— a 'supervisor' who is not an SA and not admin tier: limited to their own
//                         detachment_supervisors detachments (every position), like a scoped SA.
//                         Row-scoped RLS (sound-offs / DTR) no longer lets a supervisor read other
//                         sites, so browsing the whole client would only draw blank cells.
//   * canBrowseAllStores— admin tier or head SA of this client ONLY: sees the whole client and may
//                         narrow with `sa=<employee id>`.
//   * anyone else       — (no roles, e.g. an inactive profile, or a role the DTR does not serve)
//                         sees NO store: fail closed, like the export route's 403.
// Distinct flags — do not re-merge them (see the page's own history: folding
// 'supervisor' into admin stopped every SA being scoped).
import { checkRead, ScopeReadError } from '@/lib/export/scope-read'
import { employeeForUser } from '@/lib/employees/employee-for-user'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { isServedInPeriod, loadClosedPeriods, servedOrFilter, type ClosedPeriod } from '@/lib/detachments/served-on'
import { addDaysPHT, validPeriodParams } from '@/lib/datetime/pht'
import { isAdminRole } from '@/lib/roles'
import { intersectAllowed } from '@/lib/dtr-scope'
import { getHeadClientIds } from '@/lib/sa-scope/head'
import { loadStoreGroups } from '@/lib/store-groups/snapshot'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import { coveredDetachmentIdsOverlapping, type CoverageWindow } from '@/lib/coverage-windows-core'
import type { StoreGroupSnapshot } from '@/lib/store-groups/types'

export type DmcDetachment = {
  id: string; name: string; store_group: number | null; batch_id: string | null
  duty_ds_end: string | null; duty_ns_end: string | null; duty_ns_start: string | null
  /** 'terminated' = a closed store the DTR still shows for the periods it served (see loadDmcScope's termFloor). */
  status: string
  /** A closed store's inclusive last day served (null for an active or legacy undated one). */
  end_date: string | null
  // The duty-window inputs the McDonald's DTR page reads for the store-name shift label (lib/dmc/store-duty-info.ts). Optional: the
  // other pages' fixtures and consumers never need them.
  duty_ds_start?: string | null
  shift_cutoff_time?: string | null
  ds_count?: number | null
  ns_count?: number | null
  start_date?: string | null
}

export type DmcSaAssignmentRow = {
  detachment_id: string
  employees: { id: string; full_name: string | null } | null
}

export type DmcSaRow = { employee_id: string; full_name: string; detachment_ids: string[] }

export type DmcScope = {
  isAdminTier: boolean
  isScopedSA: boolean
  /** An SA who heads this client: reads (and, via lib/dtr-scope, writes) the whole client. */
  isHeadOfClient: boolean
  /** A supervisor with no SA role and no admin tier: scoped to their own detachment_supervisors stores. */
  isScopedSupervisor: boolean
  canBrowseAllStores: boolean
  allSAs: DmcSaRow[]
  /** The SA the grid is narrowed to (own id for a scoped SA, or the picked `sa=`). */
  effectiveSaFilter: string | null
  /** null = no narrowing (whole client): only when canBrowseAllStores (admin tier / head SA) and no `sa=` pick. [] = scoped to nothing (also a role-less viewer). */
  assignedDetachmentIds: string[] | null
  visibleDetachments: DmcDetachment[]
  visibleIds: string[]
  /**
   * The detachments the SoundoffCellCard may offer edit/delete buttons on — mirrors the
   * server write gates (lib/dtr-scope getSaActionableDetachmentIds): a scoped SA's own,
   * a head SA's whole client (`sa=` narrows the VIEW, not the permission), else [] (admins
   * are flagged separately via isAdminTier). One rule for both client DTR pages.
   */
  saDetachmentIds: string[]
}

/** Pure scope resolution — no I/O, fully unit-testable. */
export function resolveDmcScope(input: {
  roles: readonly string[]
  /** The viewer's own SA employee id (null when they have no SA employee row). */
  saEmployeeId: string | null
  saAssignments: readonly DmcSaAssignmentRow[]
  detachments: readonly DmcDetachment[]
  /** The raw `?sa=` query param. */
  saParam: string | null | undefined
  /** The viewer heads THIS client (loadDmcScope reads it; honoured only for an SA who is not in the admin tier). */
  isHeadOfClient?: boolean
  /**
   * The viewer's own detachment_supervisors detachments (all positions). Read only for a pure supervisor
   * (no SA role, no admin tier); ignored for everyone else.
   */
  ownDetachmentIds?: readonly string[]
}): DmcScope {
  const { roles, saEmployeeId, saAssignments, detachments, saParam } = input
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdminTier = isAdminRole(roles)
  const isSA = roles.includes('sa')
  const isHeadOfClient = !!input.isHeadOfClient && isSA && !isAdminTier
  const isScopedSA = isSA && !isAdminTier && !isHeadOfClient
  const isScopedSupervisor = !isSA && !isAdminTier && roles.includes('supervisor')
  // Admin tier or head of THIS client only. A plain supervisor is row-scoped by RLS now, so it is scoped here too.
  const canBrowseAllStores = isAdminTier || isHeadOfClient

  // The assignments read is not client-filtered (it spans every client), so scope the SA
  // picker + `sa=` narrowing to THIS client: an SA with no store here is not listed, and
  // picking one can no longer yield an empty grid.
  const clientDetachmentIds = new Set(detachments.map((d) => d.id))
  const saMap = new Map<string, DmcSaRow>()
  for (const row of saAssignments) {
    if (!clientDetachmentIds.has(row.detachment_id)) continue
    const emp = row.employees
    if (!emp) continue
    if (!saMap.has(emp.id)) {
      saMap.set(emp.id, { employee_id: emp.id, full_name: emp.full_name ?? '(unnamed SA)', detachment_ids: [] })
    }
    saMap.get(emp.id)!.detachment_ids.push(row.detachment_id)
  }
  const allSAs = [...saMap.values()].sort((a, b) => a.full_name.localeCompare(b.full_name))

  let assignedDetachmentIds: string[] | null = null
  let effectiveSaFilter: string | null = null
  if (isScopedSA) {
    if (saEmployeeId) {
      effectiveSaFilter = saEmployeeId
      assignedDetachmentIds = saMap.get(saEmployeeId)?.detachment_ids ?? []
    } else {
      assignedDetachmentIds = []
    }
  } else if (isScopedSupervisor) {
    // Own stores only, whatever `sa=` says. No own assignment = nothing (never the whole client).
    assignedDetachmentIds = [...(input.ownDetachmentIds ?? [])]
  } else if (canBrowseAllStores && saParam) {
    const sa = saMap.get(saParam)
    if (sa) {
      effectiveSaFilter = sa.employee_id
      assignedDetachmentIds = sa.detachment_ids
    }
  } else if (!canBrowseAllStores) {
    // Neither a scoped SA / supervisor nor a browser (a role-less viewer: an inactive profile reads as no roles; or a role the DTR
    // does not serve): no stores, never the whole client. null is reserved for canBrowseAllStores.
    assignedDetachmentIds = []
  }

  // intersectAllowed keeps the page's old `detachments.filter(d => assigned.includes(d.id))`
  // semantics (order of `detachments`, set membership) — and is the same
  // intersection every DTR write action uses.
  const visibleIds = intersectAllowed(detachments.map((d) => d.id), assignedDetachmentIds)
  const visibleSet = new Set(visibleIds)
  const visibleDetachments = detachments.filter((d) => visibleSet.has(d.id))

  const saDetachmentIds = isScopedSA
    ? (assignedDetachmentIds ?? [])
    : isHeadOfClient ? detachments.map((d) => d.id) : []

  return {
    isAdminTier, isScopedSA, isHeadOfClient, isScopedSupervisor, canBrowseAllStores, allSAs, effectiveSaFilter,
    assignedDetachmentIds, visibleDetachments, visibleIds, saDetachmentIds,
  }
}

export type DmcScopeLoad = DmcScope & {
  /**
   * Every ACTIVE detachment of the client (what the page's grid is drawn from), plus — when `termFloor` was passed — the closed
   * ones whose last day is on or after it (flagged by `status` / `end_date`). Callers narrow to the shown period with
   * narrowDmcScopeToPeriod, and derive the period list from dmcPeriodBatchIds (never from closed stores).
   */
  detachments: DmcDetachment[]
  /**
   * Group names for the "Group 22 · Iloilo" label (page chip, and the search the chip
   * feeds). null = the snapshot failed to load: labels fall back to the number only.
   * A LABEL, not scope — a failure here must never fail the page or the export.
   */
  groupSnapshot: StoreGroupSnapshot | null
  /**
   * Set by withCoverageRead ONLY when it added stores the viewer reaches through coverage alone (not own, not head / admin):
   * `ids` are those stores, `windows` the viewer's coverage windows. Anything that reads those stores with the SERVICE ROLE
   * (the DAR context) must narrow them to the covered dates (narrowDarContextToCoverage); session RLS already does for the grid.
   */
  coverageOnly?: { ids: string[]; windows: CoverageWindow[] }
}

/** The viewer's own detachment_supervisors detachments (every position, alias-aware); either read failing throws ScopeReadError. */
async function loadOwnDetachmentIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
): Promise<string[]> {
  // employeeForUser: primary login wins, a lone alias is used, an ambiguous pair is no row (an empty scope) — never PostgREST's multiple-rows error.
  const { row: emp, error: empErr } = await employeeForUser<{ id: string }>(supabase, userId, 'id')
  if (empErr) throw new ScopeReadError('supervisor employee lookup', empErr.message)
  if (!emp?.id) return []
  const rows = checkRead(await supabase.from('detachment_supervisors').select('detachment_id').eq('employee_id', emp.id), 'supervisor assignments').data as Array<{ detachment_id: string }> | null
  return (rows ?? []).map((r) => r.detachment_id)
}

/**
 * The page's Phase-1 reads + scope resolution. `supabase` is the viewer's own
 * (RLS-bound) client; `clientName` is the exact `clients.name` ('McDonalds' /
 * 'Planet Sports').
 *
 * `roles` come from the CALLER, who already read them once (loadViewerRoles) and
 * made its access decision on them. They are deliberately not re-read here: a
 * second profile read that errored used to come back as "no roles", which is
 * "not a scoped SA", which is the whole client.
 *
 * Fail closed: every read that decides scope is checked, and a failure THROWS
 * (ScopeReadError) instead of falling back to a wider set. The export route turns
 * that into a 500; the page lets it reach its error boundary.
 */
export async function loadDmcScope(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: {
    userId: string; roles: readonly string[]; clientName: string; saParam: string | null | undefined
    /**
     * Also load closed (terminated) stores whose last day is on or after this PHT date: the DTR is a period report and payroll
     * needs a closed store's hours for the periods it served. Absent = active stores only.
     */
    termFloor?: string
  },
): Promise<DmcScopeLoad> {
  const { roles } = opts
  const isScopedSA = roles.includes('sa') && !isAdminRole(roles)
  const isScopedSupervisor = !roles.includes('sa') && !isAdminRole(roles) && roles.includes('supervisor')
  const [clientRes, saAssignmentsRes, saEmpRes, ownDetachmentIds] = await Promise.all([
    supabase.from('clients').select('id').eq('name', opts.clientName).single(),
    supabase
      .from('detachment_supervisors')
      .select('detachment_id, employee_id, employees!inner(id, full_name, employee_type)')
      .eq('employees.employee_type', 'sa'),
    // Only a scoped SA's own employee row matters; skip the lookup for everyone else. employeeForUser: primary login wins, a lone
    // alias is used, an ambiguous pair is no row (an empty scope): never PostgREST's multiple-rows error on a login that is one SA row's
    // user_id and another's linked login.
    isScopedSA
      ? employeeForUser<{ id: string }>(supabase, opts.userId, 'id', { types: ['sa'] })
      : Promise.resolve({ row: null, error: null }),
    // A pure supervisor is scoped to their own detachment_supervisors stores (every position, alias-aware).
    // A failed read THROWS (checked), never [] = an empty grid and a 200 header-only export.
    isScopedSupervisor ? loadOwnDetachmentIds(supabase, opts.userId) : Promise.resolve(null),
  ])
  // A client row that is simply absent (no error) scopes to NO detachments — never
  // to an unfiltered detachments query.
  const clientId = (checkRead(clientRes, 'client').data as { id: string } | null)?.id
  checkRead(saAssignmentsRes, 'SA assignments')
  if (saEmpRes.error) throw new ScopeReadError('SA employee lookup', saEmpRes.error.message)
  const saEmployeeId = saEmpRes.row?.id ?? null

  const [detachmentsRaw, groupSnapshot] = await Promise.all([
    !clientId ? Promise.resolve({ data: [] as DmcDetachment[] }) : (() => {
      const q = supabase
        // pii-read: open-columns — the filter is built from status, end date and other open columns
        .from('detachments')
        .select('id, name, store_group, batch_id, duty_ds_start, duty_ds_end, duty_ns_end, duty_ns_start, shift_cutoff_time, ds_count, ns_count, start_date, status, end_date')
        .eq('client_id', clientId)
      // Terminated stores are not operational work (CLAUDE.md #9), except as history: with a termFloor the DTR also carries the
      // closed stores that ran on or after it (a coarse filter; narrowDmcScopeToPeriod makes it exact for the shown period).
      const filtered = opts.termFloor
        ? q.or(servedOrFilter(opts.termFloor))
        : q.in('status', [...DETACHMENT_ACTIVE_STATUSES])
      return filtered
        .order('store_group', { ascending: true, nullsFirst: false })
        .order('name')
    })(),
    // Group chip text (store-groups extra E2). A failed snapshot must not break the DTR.
    clientId
      ? loadStoreGroups(supabase, clientId).catch((e: unknown): StoreGroupSnapshot | null => {
          console.error('[dtr] load_store_groups failed; labelling groups by number only', e)
          return null
        })
      : Promise.resolve(null),
  ])
  const detachmentsRes = clientId ? checkRead(detachmentsRaw as { error?: { message?: string } | null; status?: number; data: unknown }, 'detachments') : detachmentsRaw
  const detachments = (detachmentsRes.data ?? []) as DmcDetachment[]

  // Head SA: only for a session user viewing their OWN scope (getHeadClientIds answers for the
  // signed-in user; a failure returns [] = own scope). Skipped for the admin tier / non-SAs.
  const headClients = roles.includes('sa') && !isAdminRole(roles) ? await getHeadClientIds() : []

  const scope = resolveDmcScope({
    roles,
    isHeadOfClient: !!clientId && headClients.includes(clientId),
    saEmployeeId,
    saAssignments: (saAssignmentsRes.data ?? []) as DmcSaAssignmentRow[],
    ownDetachmentIds: ownDetachmentIds ?? undefined,
    detachments,
    saParam: opts.saParam,
  })
  return { ...scope, detachments, groupSnapshot }
}

/**
 * The batches the payroll-period list and the default period come from: the ACTIVE stores' only, so a closed store in some other
 * batch can never change what an SA is offered or which period opens first. Falls back to every store's batch only when none is
 * active (a client with nothing running still gets its periods).
 */
export function dmcPeriodBatchIds(detachments: readonly DmcDetachment[]): string[] {
  const active = detachments.filter((d) => d.status !== 'terminated')
  const source = active.length > 0 ? active : detachments
  return Array.from(new Set(source.map((d) => d.batch_id).filter((x): x is string => !!x)))
}

/**
 * The `termFloor` for a DTR page: early enough for any period it can show. The URL period when valid, else the default period (the
 * current half-month, which starts within the last 31 days). Pure; `today` comes from the caller (invariant #5).
 */
export function dmcTermFloor(
  periodStartParam: string | null | undefined,
  periodEndParam: string | null | undefined,
  today: string,
): string {
  const floor = addDaysPHT(today, -31)
  const urlStart = validPeriodParams(periodStartParam, periodEndParam)?.start
  return urlStart && urlStart < floor ? urlStart : floor
}

/**
 * The scope for one period: drops the closed stores that did not serve any day of [periodStart, periodEnd] (closed before it, or
 * closed for the whole of it by a closure interval). Active stores always stay. A store that ran 1-14 Oct stays in the 1-15 Oct
 * DTR (the days after its last day are muted by the grid), because payroll needs its hours visible. Pure.
 */
export function narrowDmcScopeToPeriod<T extends DmcScopeLoad>(
  scope: T,
  closures: readonly ClosedPeriod[],
  periodStart: string,
  periodEnd: string,
): T {
  const keep = (d: DmcDetachment) => d.status !== 'terminated' || isServedInPeriod(d, closures, periodStart, periodEnd)
  const detachments = scope.detachments.filter(keep)
  const visibleDetachments = scope.visibleDetachments.filter(keep)
  return { ...scope, detachments, visibleDetachments, visibleIds: visibleDetachments.map((d) => d.id) }
}

/**
 * READ-ONLY widening (#2102): a scoped SA or pure supervisor who COVERS another store of this client during [periodStart, periodEnd]
 * (dar_supervisor_coverage, the coverage arm of the row-scope RLS from 20261201100000) also sees that store in the grid and the
 * exports; RLS still keeps only the dates the window covers. Only `visibleIds` / `visibleDetachments` grow. `assignedDetachmentIds`
 * and `saDetachmentIds` (what write / confirm / edit / roster buttons and actions are gated on) stay the viewer's OWN sites: coverers read, they do not edit.
 * Head SAs and the admin tier already browse the whole client. A failed coverage read THROWS ScopeReadError (never falls back to the own
 * list: an export would be a 200 file silently missing the covered store); the page reaches its error boundary, the export answers 500.
 * `coverageOnly` on the result lists the stores reached through coverage alone, for the service-role DAR context to be date-limited.
 */
export async function withCoverageRead<T extends DmcScopeLoad>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  scope: T,
  periodStart: string,
  periodEnd: string,
): Promise<T & Pick<DmcScopeLoad, 'coverageOnly'>> {
  if (!scope.isScopedSA && !scope.isScopedSupervisor) return scope
  const res = await loadViewerCoverageWindows(supabase, userId, { from: periodStart, to: periodEnd })
  if (!res.ok) throw new ScopeReadError('coverage windows')
  const covered = new Set(coveredDetachmentIdsOverlapping(res.windows, periodStart, periodEnd))
  const have = new Set(scope.visibleIds)
  const extra = new Set(scope.detachments.filter((d) => covered.has(d.id) && !have.has(d.id)).map((d) => d.id))
  if (extra.size === 0) return scope
  // Keep the page's order (the grid is drawn in `detachments` order).
  const visibleDetachments = scope.detachments.filter((d) => have.has(d.id) || extra.has(d.id))
  return { ...scope, visibleDetachments, visibleIds: visibleDetachments.map((d) => d.id), coverageOnly: { ids: [...extra], windows: res.windows } }
}

/** loadClosedPeriods for the closed stores in the scope (none = no read), then narrowDmcScopeToPeriod. */
export async function narrowLoadedDmcScope<T extends DmcScopeLoad>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  scope: T,
  periodStart: string,
  periodEnd: string,
): Promise<T> {
  const closedIds = scope.detachments.filter((d) => d.status === 'terminated').map((d) => d.id)
  const closures = await loadClosedPeriods(supabase, closedIds)
  return narrowDmcScopeToPeriod(scope, closures, periodStart, periodEnd)
}
