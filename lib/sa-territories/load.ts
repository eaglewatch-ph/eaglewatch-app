// Server-side loader for the SA territory map. Call it only AFTER the page gates
// (requireSectionViewPage, requireSaOrAdminPage).
//
//  - Stores and assignments: `sa_territory_current` under the viewer's own session (RLS applies), paged with
//    fetchAllRows in a stable order.
//  - Home coordinates are personal data: `sa_territory_homes` is service_role-only, so it is read with the admin
//    client, and only for a viewer who may see homes (an SA: their own; an admin: all of them with the `human-resources`
//    section view, else only their own, as an SA does). A viewer with 'own' scope reads `sa_territory_own_home`, so the
//    service-role call never returns anyone else's coordinates to them (the identity rule is in SQL, fail-closed); the shaping
//    step still cuts to their own employee id as a second layer.
//  - Coordinates are never logged; failures log a code only and surface a fixed retry message.
import 'server-only'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { employeeForUser } from '@/lib/employees/employee-for-user'
import { fetchAllRows, FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { TERRITORY_CLIENTS, type TerritoryClientKey } from './clients'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import type {
  ClassifiedStore,
  StoreAssignee,
  TerritoryHome,
  TerritoryPageData,
  TerritorySa,
  TerritoryStore,
  TerritoryViewer,
} from './types'

/** One `sa_territory_current` row: a store joined to one SA-relevant assignment (all ds_* NULL when none). */
export interface TerritoryCurrentRow {
  detachment_id: string
  store_name: string
  store_code: string | null
  status: string
  latitude: number | null
  longitude: number | null
  area: string | null
  city: string | null
  store_region: string | null
  ds_id: string | null
  ds_position: string | null
  sa_employee_id: string | null
  sa_name: string | null
  sa_employee_type: string | null
}

/** One `sa_territory_homes` / `sa_territory_own_home` row. */
export interface TerritoryHomeRow {
  employee_id: string
  latitude: number
  longitude: number
  geocode_precision: string | null
}

/** The canonical SA assignment (Decision 5): the mirror triggers and Manpower use this exact position. */
const SA_POSITION = 'Security Assistant'
const SA_EMPLOYEE_TYPE = 'sa'
/** Geocode precisions the detachment geocoding screens treat as precise (geocode-scope.ts isPreciseRow). */
const PRECISE_PRECISIONS = new Set(['rooftop', 'range', 'manual'])

export const TERRITORY_LOAD_ERROR = 'Could not load the territory map. Please try again.'

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function classify(rows: readonly TerritoryCurrentRow[]): { assignee: StoreAssignee; saEmployeeIds: string[]; reason: string | null } {
  const assigned = rows.filter((r) => r.ds_id !== null)
  const saPosition = assigned.filter((r) => r.ds_position === SA_POSITION)
  const saElsewhere = assigned.filter((r) => r.ds_position !== SA_POSITION && r.sa_employee_type === SA_EMPLOYEE_TYPE)
  const saEmployeeIds = saPosition.map((r) => r.sa_employee_id).filter((id): id is string => id !== null)

  const reasons: string[] = []
  if (saPosition.length > 1) reasons.push(`${saPosition.length} SA assignments`)
  if (saPosition.length === 1) {
    const holder = saPosition[0]
    if (holder.sa_employee_id === null) reasons.push('The SA assignment has no employee')
    else if (holder.sa_employee_type !== SA_EMPLOYEE_TYPE) reasons.push('The SA position is held by an employee who is not an SA')
  }
  if (saElsewhere.length > 0) reasons.push('An SA is assigned under another position')

  if (reasons.length > 0) return { assignee: { kind: 'needs_review' }, saEmployeeIds, reason: reasons.join('; ') }
  if (saPosition.length === 1 && saEmployeeIds.length === 1) {
    return { assignee: { kind: 'sa', employeeId: saEmployeeIds[0] }, saEmployeeIds, reason: null }
  }
  return { assignee: { kind: 'unassigned' }, saEmployeeIds, reason: null }
}

/** Which homes a viewer may see: every SA's (an admin with the `human-resources` view) or only their own. */
export type TerritoryHomesScope = 'all' | 'own'

/** The viewer's own employee row, for the one SA entry that does not come from an assignment row. */
export interface TerritoryOwnEmployee {
  id: string
  fullName: string | null
  employeeType: string | null
}

/**
 * Pure: turns the two RPC results into the plain data the page renders. Stores keep their first-seen order;
 * every store is kept (coordinate-less ones are counted in `unmappedCount`, never dropped).
 * `own` lets an SA with no eligible McDonald's assignment keep their own home pin: `sas` is otherwise built from
 * assignment rows only. `homeTargetIds` are the SAs the proposal editor can pick (see `loadPickableSas`); only their homes,
 * when they cover no store, go into `otherHomes`. Null (no editor) leaves it empty (h23: project on the server).
 * `homesScope` is separate from `viewer.isAdmin` (which also drives the proposal editor): an admin without the
 * `human-resources` view gets 'own'. Defaults to 'own' (fail closed): 'all' must be passed on purpose.
 */
export function shapeTerritoryData(
  rows: readonly TerritoryCurrentRow[],
  homes: readonly TerritoryHomeRow[],
  viewer: TerritoryViewer,
  own: TerritoryOwnEmployee | null = null,
  homeTargetIds: ReadonlySet<string> | null = null,
  homesScope: TerritoryHomesScope = 'own',
): TerritoryPageData {
  const byStore = new Map<string, TerritoryCurrentRow[]>()
  for (const r of rows) {
    const list = byStore.get(r.detachment_id)
    if (list) list.push(r)
    else byStore.set(r.detachment_id, [r])
  }

  const stores: ClassifiedStore[] = []
  let unmappedCount = 0
  for (const group of byStore.values()) {
    const first = group[0]
    const { assignee, saEmployeeIds, reason } = classify(group)
    const mapped = isNum(first.latitude) && isNum(first.longitude)
    if (!mapped) unmappedCount += 1
    const store: TerritoryStore = {
      detachmentId: first.detachment_id,
      name: first.store_name,
      storeCode: first.store_code,
      status: first.status,
      lat: mapped ? first.latitude : null,
      lng: mapped ? first.longitude : null,
      area: first.area,
      city: first.city,
      storeRegion: first.store_region,
      saEmployeeIds,
      needsReview: assignee.kind === 'needs_review',
      needsReviewReason: reason,
    }
    stores.push({ store, assignee })
  }

  const visibleHomes = new Map<string, TerritoryHome>()
  if (viewer.canSeeHomes) {
    for (const h of homes) {
      if (homesScope === 'own' && h.employee_id !== viewer.ownEmployeeId) continue
      if (!isNum(h.latitude) || !isNum(h.longitude)) continue
      visibleHomes.set(h.employee_id, {
        lat: h.latitude,
        lng: h.longitude,
        approximate: !PRECISE_PRECISIONS.has(h.geocode_precision ?? ''),
      })
    }
  }

  const sas = new Map<string, TerritorySa>()
  for (const r of rows) {
    if (r.ds_id === null || r.sa_employee_id === null || sas.has(r.sa_employee_id)) continue
    sas.set(r.sa_employee_id, {
      employeeId: r.sa_employee_id,
      name: r.sa_name?.trim() || 'Unknown SA',
      employeeType: r.sa_employee_type ?? '',
      home: visibleHomes.get(r.sa_employee_id) ?? null,
    })
  }

  if (own && own.employeeType === SA_EMPLOYEE_TYPE && own.id === viewer.ownEmployeeId && !sas.has(own.id)) {
    const home = visibleHomes.get(own.id) ?? null
    if (home) {
      sas.set(own.id, { employeeId: own.id, name: own.fullName?.trim() || 'Unknown SA', employeeType: SA_EMPLOYEE_TYPE, home })
    }
  }

  // The already-authorised homes of pickable SAs who cover no store: the proposal editor needs them for free SAs (km in the
  // proposed stats, Suggest-balance targets) and nobody else does. visibleHomes is empty unless canSeeHomes, and an SA viewer
  // never gets other people's.
  const otherHomes: Record<string, TerritoryHome> = {}
  if (viewer.isAdmin && homesScope === 'all' && homeTargetIds) {
    for (const [employeeId, h] of visibleHomes) if (homeTargetIds.has(employeeId) && !sas.has(employeeId)) otherHomes[employeeId] = h
  }

  return { stores, sas: [...sas.values()], viewer: { ...viewer }, unmappedCount, otherHomes }
}

/** Logs a failure by code only: the messages and rows of these reads can carry coordinates. */
export function logReadFailure(stage: string, e: unknown): void {
  const code = e instanceof FetchAllRowsError ? e.code : undefined
  console.error('[sa-territories] read failed', { kind: stage, code: code ?? 'unknown' })
}

/**
 * The `clients.id` of THIS database for a territory client, by name (MCDO_CLIENT_ID is the production uuid only; every other
 * database seeds clients with fresh ids). Fails closed: no row, several rows, or a read error all give the fixed retry message,
 * never a guess. Session client: `clients` is readable by every signed-in user.
 */
export async function resolveTerritoryClientId(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural Supabase client (repo pattern at the typed-Database boundary)
  supabase: any,
  key: TerritoryClientKey,
): Promise<string> {
  const res = await supabase.from('clients').select('id').eq('name', TERRITORY_CLIENTS[key].clientName).limit(2)
  const rows = res.error ? null : (res.data as { id: string }[] | null)
  if (!rows || rows.length !== 1 || typeof rows[0].id !== 'string') {
    const code = res.error ? 'read_error' : !rows || rows.length === 0 ? 'client_missing' : 'client_ambiguous'
    console.error('[sa-territories] read failed', { kind: 'client', code })
    throw new Error(TERRITORY_LOAD_ERROR)
  }
  return rows[0].id
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural Supabase client (repo pattern at the typed-Database boundary)
async function readCurrentRows(supabase: any, clientId: string): Promise<TerritoryCurrentRow[]> {
  try {
    return await fetchAllRows<TerritoryCurrentRow>(
      () => supabase.rpc('sa_territory_current', { p_client_id: clientId }),
      1000,
      { tiebreak: ['detachment_id', 'ds_id'] },
    )
  } catch (e) {
    logReadFailure('stores', e)
    throw new Error(TERRITORY_LOAD_ERROR)
  }
}

/**
 * The classified stores and their SAs' names, WITHOUT any home: no service-role read at all. For the filtered PDF, which
 * must pick the same stores as the screen. Session client; call only after the route's gates.
 */
export async function loadTerritoryStores(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
  supabase: any,
  clientKey: TerritoryClientKey,
): Promise<{ stores: ClassifiedStore[]; sas: TerritorySa[] }> {
  const rows = await readCurrentRows(supabase, await resolveTerritoryClientId(supabase, clientKey))
  const { stores, sas } = shapeTerritoryData(rows, [], { isAdmin: false, ownEmployeeId: null, canSeeHomes: false })
  return { stores, sas }
}

export interface TerritoryLoadViewer {
  userId: string
  /** `requireSaOrAdminPage().isAdmin` (admin / super_admin / department_manager). */
  isAdminViewer: boolean
}

/**
 * `homeTargetIds`: the pickable SA ids of a viewer who gets the proposal editor (null for everyone else); it limits
 * `otherHomes` to the free SAs the editor can actually pick.
 */
export async function loadTerritoryData(
  viewer: TerritoryLoadViewer,
  homeTargetIds: ReadonlySet<string> | null = null,
  clientKey: TerritoryClientKey = 'mcdo',
): Promise<TerritoryPageData> {
  const supabase = await createClient()

  const own = await employeeForUser<{ id: string; full_name: string | null; employee_type: string | null }>(
    supabase,
    viewer.userId,
    'identity',
  )
  if (own.error) {
    logReadFailure('employee', null)
    throw new Error(TERRITORY_LOAD_ERROR)
  }
  const ownEmployeeId = own.row?.id ?? null

  // An admin with the human-resources view sees every home; everyone else (an SA, or an admin without that view, #1796)
  // sees only their own, so a login with no employee row has nothing to show.
  // canViewSection fails closed on a null access, a non-active profile (roles blanked) and no classifications.
  const homesScope: TerritoryHomesScope =
    viewer.isAdminViewer && canViewSection(await getAdminAccess(), 'human-resources') ? 'all' : 'own'
  const canSeeHomes = homesScope === 'all' || ownEmployeeId !== null
  const shapeViewer: TerritoryViewer = { isAdmin: viewer.isAdminViewer, ownEmployeeId, canSeeHomes }

  const clientId = await resolveTerritoryClientId(supabase, clientKey)

  const rows = await readCurrentRows(supabase, clientId)

  let homes: TerritoryHomeRow[] = []
  if (canSeeHomes) {
    try {
      const admin = createAdminClient()
      homes = await fetchAllRows<TerritoryHomeRow>(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
        () =>
          homesScope === 'all'
            ? (admin as any).rpc('sa_territory_homes', { p_actor: viewer.userId, p_client_id: clientId })
            : (admin as any).rpc('sa_territory_own_home', { p_actor: viewer.userId }),
        1000,
        { tiebreak: 'employee_id' },
      )
    } catch (e) {
      logReadFailure('homes', e)
      throw new Error(TERRITORY_LOAD_ERROR)
    }
  }

  return shapeTerritoryData(
    rows,
    homes,
    shapeViewer,
    own.row ? { id: own.row.id, fullName: own.row.full_name, employeeType: own.row.employee_type } : null,
    homeTargetIds,
    homesScope,
  )
}
