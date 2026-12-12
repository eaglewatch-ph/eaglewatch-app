import type { SaClientFilter } from '@/lib/dashboard/role-home/types'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

export type SaScopeStore = { id: string; name: string; clientName: string | null; detachmentId: string | null }

/**
 * Pure: is a detachment's status one that keeps its stores on SA current-work surfaces?
 * A terminated (closed) store keeps its SA assignment rows on purpose so a reopened store gets its SA back,
 * so the surfaces that list "my stores" hide it by status instead. An unknown status (null / not read) is
 * kept: a failed status read must not make an SA's stores vanish.
 */
export function isOperationalDetachmentStatus(status: string | null | undefined): boolean {
  if (status == null) return true
  return (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(status)
}

/** Detachment id -> status for `ids` (chunked + paged, errors inspected). A failed read degrades to {} so a
 *  status outage shows the SA's full scope (today's behaviour) rather than an empty one. */
export async function loadDetachmentStatuses(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  ids: string[],
): Promise<Record<string, string | null>> {
  const unique = [...new Set(ids.filter(Boolean))]
  if (unique.length === 0) return {}
  try {
    const rows = await selectAllInChunks<{ id: string; status: string | null }>(unique, (chunk) =>
      sb.from('detachments').select('id, status').in('id', chunk))
    return Object.fromEntries(rows.map((r) => [r.id, r.status ?? null]))
  } catch (e) {
    console.warn('[sa-scope] detachment status read failed; showing full scope', { error: e })
    return {}
  }
}

/** Map a client name to its home-tile bucket. */
export function clientBucket(clientName: string | null): Exclude<SaClientFilter, 'all'> {
  if (clientName === 'McDonalds') return 'McDonalds'
  if (clientName === 'Planet Sports') return 'Planet Sports'
  return 'Other'
}

/**
 * Pure: the detachments a per-client SA-home card covers under `clientFilter`.
 *   all      -> every scoped detachment (`detachmentIds`)
 *   specific -> the detachments of that client's store rows UNION every scoped detachment whose own client
 *               buckets to it (`detachmentClients`: detachmentId -> client name).
 * The second arm matters because a Planet Sports store row may carry a NULL detachment_id (and a head SA's
 * or an ordinary SA's PS detachments can come with no store row at all), so deriving detachments from the
 * store rows alone scoped such a card to nothing. 'Other' still works: it is the bucket of everything that
 * is not McDonalds / Planet Sports. Order: store-derived first, then the rest, deduped.
 */
export function detachmentIdsForClientFilter(args: {
  clientFilter: SaClientFilter
  detachmentIds: string[]
  stores: { clientName: string | null; detachmentId: string | null }[]
  detachmentClients: Record<string, string | null>
}): string[] {
  if (args.clientFilter === 'all') return args.detachmentIds
  const out = new Set<string>()
  for (const s of args.stores) {
    if (s.detachmentId && clientBucket(s.clientName) === args.clientFilter) out.add(s.detachmentId)
  }
  for (const id of args.detachmentIds) {
    if (clientBucket(args.detachmentClients[id] ?? null) === args.clientFilter) out.add(id)
  }
  return [...out]
}

/** Pure: canonical-ordered tile list from a set of client names. */
export function deriveSaClients(clientNames: (string | null)[]): Exclude<SaClientFilter, 'all'>[] {
  const set = new Set<Exclude<SaClientFilter, 'all'>>()
  for (const n of clientNames) set.add(clientBucket(n))
  const order: Exclude<SaClientFilter, 'all'>[] = ['McDonalds', 'Planet Sports', 'Other']
  return order.filter((c) => set.has(c))
}

/** Reader: resolve a subject SA's scope by their employees.id. Works for the
 *  signed-in SA AND for super-admin 'view-as' preview (parameterized by id).
 *  Mirrors requireSaOrAdmin's SA branch: sa_store_assignments (+ embedded store
 *  client) UNION detachment_supervisors WHERE position='Security Assistant'. */
export async function getSaScopeForEmployee(
  supabase: unknown,
  employeeId: string,
): Promise<{
  storeIds: string[]
  stores: SaScopeStore[]
  detachmentIds: string[]
  /** detachmentId -> client name, for every id in `detachmentIds` (null = no client). */
  detachmentClients: Record<string, string | null>
  clients: Exclude<SaClientFilter, 'all'>[]
}> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  const { data: asgn } = await sb
    .from('sa_store_assignments')
    .select('store_id, stores!inner(id, name, detachment_id, clients(id, name), detachments(client_id, clients(id, name)))')
    .eq('sa_id', employeeId)

  const allStores: SaScopeStore[] = []
  const seen = new Set<string>()
  for (const row of (asgn ?? []) as any[]) {
    const s = row.stores
    if (!s || seen.has(s.id)) continue
    seen.add(s.id)
    const client = s.clients ?? s.detachments?.clients ?? null
    allStores.push({ id: s.id, name: s.name, clientName: client?.name ?? null, detachmentId: s.detachment_id ?? null })
  }
  allStores.sort((a, b) => a.name.localeCompare(b.name))

  const { data: dsRows } = await sb
    .from('detachment_supervisors')
    .select('detachment_id')
    .eq('employee_id', employeeId)
    .eq('position', 'Security Assistant')

  const allDetIds = new Set<string>()
  for (const s of allStores) if (s.detachmentId) allDetIds.add(s.detachmentId)
  for (const r of ((dsRows ?? []) as { detachment_id: string }[])) if (r.detachment_id) allDetIds.add(r.detachment_id)

  // Assignment rows are kept when a store closes (so a reopened store gets its SA back); the home scope hides
  // terminated detachments here. A store with no detachment can't be judged and stays.
  const statusById = await loadDetachmentStatuses(sb, Array.from(allDetIds))
  const isLive = (detId: string | null) => !detId || isOperationalDetachmentStatus(statusById[detId])
  const stores = allStores.filter((s) => isLive(s.detachmentId))
  const detachmentIds = Array.from(allDetIds).filter((id) => isLive(id))

  // Tile set: store client names + the client of each scoped detachment
  // (detachment-only assignments carry no store clientName). detachments has a
  // single FK to clients → bare embed is safe. Chunk to respect the URL-length rule.
  const clientNames: (string | null)[] = stores.map((s) => s.clientName)
  const detachmentClients: Record<string, string | null> = {}
  if (detachmentIds.length) {
    const detRows = await selectAllInChunks<{ id: string; clients: { name: string } | null }>(
      detachmentIds,
      (chunk) => sb.from('detachments').select('id, clients(name)').in('id', chunk),
    ).catch((e: unknown) => {
      console.warn('[sa-scope] detachment clients read failed; tiles degrade', { error: e })
      return [] as { id: string; clients: { name: string } | null }[]
    })
    for (const d of detRows) {
      clientNames.push(d.clients?.name ?? null)
      detachmentClients[d.id] = d.clients?.name ?? null
    }
  }

  return { storeIds: stores.map((s) => s.id), stores, detachmentIds, detachmentClients, clients: deriveSaClients(clientNames) }
}
