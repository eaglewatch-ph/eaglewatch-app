// Batch-resolve profiles → linked employees. Chunked at 50 so we never stuff
// 100+ UUIDs into one .or() (URL-length trap — the OLD accessibility page did
// exactly that with all 333 active profile ids).
import type { GroupLink } from './group'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_II_ACTIVE_STATUSES } from '@/lib/employee-statuses'
import { resolveLoginOwners, type ChaseEmployee } from './chase'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = any

export type LinkedEmployee = {
  id: string
  primary_user_id: string | null
  full_name: string | null
  guard_code: string | null
  detachment_id: string | null
  detachment_name: string | null
}

const CHUNK = 50

type EmployeeRow = {
  id: string; user_id: string | null; linked_user_ids: string[] | null
  full_name: string | null; guard_code: string | null; detachment_id: string | null
  status?: string | null; is_placeholder?: boolean | null
  detachments: { name: string | null } | null
}

/** login id -> the employee it belongs to. A login several employees list (linked_user_ids is not unique) goes to its ACTIVE roster owner by the
 *  chase table's own rule (resolveLoginOwners over the rows read here: every lister of a requested login is among them), so a resigned
 *  employee never names a nudge or picks its supervisor digest; a login no active employee lists falls back to the first lister by id. */
export async function fetchEmployeesByUserIds(
  client: AnyClient, userIds: string[],
): Promise<Map<string, LinkedEmployee>> {
  const chunks: string[][] = []
  for (let i = 0; i < userIds.length; i += CHUNK) {
    chunks.push(userIds.slice(i, i + CHUNK))
  }

  // Fan out the chunk queries in parallel — a handful of small round-trips
  // instead of one sequential await per 50-id chunk.
  const results = await Promise.all(
    chunks.map((chunk) =>
      client
        .from('employees')
        // employees has TWO detachment FKs → must disambiguate the embed.
        .select('id, user_id, linked_user_ids, full_name, guard_code, detachment_id, status, is_placeholder, detachments!detachment_id(name)')
        .or(`user_id.in.(${chunk.join(',')}),linked_user_ids.ov.{${chunk.join(',')}}`),
    ),
  )

  // One fixed order (id), whatever order the chunks answered in: first-wins below must not depend on it.
  const rows = (results as Array<{ data: EmployeeRow[] | null }>)
    .flatMap((r) => r.data ?? [])
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const isRoster = (e: EmployeeRow) =>
    (EMPLOYEE_II_ACTIVE_STATUSES as readonly string[]).includes(e.status ?? '') && !(e.is_placeholder === true && e.guard_code == null)
  const roster: ChaseEmployee[] = rows.filter(isRoster).map((e) => ({
    id: e.id, fullName: e.full_name, guardCode: e.guard_code, userId: e.user_id, linkedUserIds: e.linked_user_ids ?? [],
    detachmentId: e.detachment_id, detachmentName: e.detachments?.name ?? null,
  }))
  const owners = resolveLoginOwners(roster, linksOf(rows))
  const byId = new Map(rows.map((e) => [e.id, e]))

  const map = new Map<string, LinkedEmployee>()
  // A guard's own logins share ONE LinkedEmployee object per login (the nudge core groups accounts on it): build it once per employee.
  const shared = new Map<string, LinkedEmployee>()
  const rowFor = (e: EmployeeRow): LinkedEmployee => {
    let row = shared.get(e.id)
    if (!row) {
      row = {
        id: e.id, primary_user_id: e.user_id, full_name: e.full_name, guard_code: e.guard_code,
        detachment_id: e.detachment_id, detachment_name: e.detachments?.name ?? null,
      }
      shared.set(e.id, row)
    }
    return row
  }
  for (const [login, ownerId] of owners) {
    const e = byId.get(ownerId)
    if (e) map.set(login, rowFor(e))
  }
  for (const e of rows) {
    for (const login of [e.user_id, ...(e.linked_user_ids ?? [])]) if (login && !map.has(login)) map.set(login, rowFor(e))
  }
  return map
}

/** The first-wins login -> link map of fetchMultiAccountLinks, over the given employees (2+ logins each), in the order given. */
function linksOf(rows: Array<Pick<EmployeeRow, 'id' | 'user_id' | 'linked_user_ids'>>): Map<string, GroupLink> {
  const map = new Map<string, GroupLink>()
  for (const e of rows) {
    const ids = [e.user_id, ...(e.linked_user_ids ?? [])].filter((u): u is string => !!u)
    if (ids.length < 2) continue
    const link: GroupLink = { employeeId: e.id, primaryUserId: e.user_id }
    for (const u of ids) if (!map.has(u)) map.set(u, link)
  }
  return map
}

/** Account-linkage map for guard-centric grouping: userId → {employeeId,
 *  primaryUserId} for every employee with 2+ linked accounts. Multi-account
 *  employees are rare (~28 rows) but the read is paged anyway, past PostgREST's
 *  1,000-row cap; accounts absent from the map are singletons.
 *
 *  A failed read: `strict` THROWS (the accessibility page shows its error rather
 *  than singleton rows that disagree with the chase table); otherwise (nav badge,
 *  anomaly rule: they must not break every page) it logs and returns an empty
 *  map, every account a singleton. */
export async function fetchMultiAccountLinks(client: AnyClient, opts?: { strict?: boolean }): Promise<Map<string, GroupLink>> {
  let rows: Array<Pick<EmployeeRow, 'id' | 'user_id' | 'linked_user_ids'>> = []
  try {
    // First-wins below needs a fixed order: fetchAllRows orders every page by id, and the chase table classifies against this same map.
    rows = await fetchAllRows(() =>
      client.from('employees').select('id, user_id, linked_user_ids').neq('linked_user_ids', '{}'),
    )
  } catch (error) {
    if (opts?.strict) throw error
    console.error('[accessibility] multi-account links read failed', { error })
  }
  return linksOf(rows)
}
