// lib/sa-scope/head.ts
// Head SA per client (spec docs/superpowers/specs/2026-10-08-head-sa-design.md §5.1).
// The DB predicate sa_head_client_ids() is the ONE definition of "head of which
// clients" (effective-only, alias-aware) — never re-derive it in TS. Every reader
// here fails SAFE: an error means "no head scope", never "everything".
import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export type HeadStore = {
  id: string
  name: string
  clientId: string | null
  clientName: string | null
  detachmentId: string | null
}

// null = the lookup failed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function lookUpHeadClientIds(supabase: any): Promise<string[] | null> {
  try {
    const { data, error } = await supabase.rpc('sa_head_client_ids')
    if (error) {
      console.warn('[head-sa] sa_head_client_ids failed; using own scope only', { error })
      return null
    }
    return ((data ?? []) as string[]).filter(Boolean)
  } catch (e) {
    console.warn('[head-sa] sa_head_client_ids threw; using own scope only', { error: e })
    return null
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadHeadClientIds(supabase: any): Promise<string[]> {
  return (await lookUpHeadClientIds(supabase)) ?? []
}

/** null = the lookup FAILED: for a caller that must not take a failure for "not a head".
 *  Zero-arg + request-cached: React cache() keys on argument identity, and createClient()
 *  returns a new object per call, so a (supabase) argument would never hit the cache. */
export const getHeadClientIdsOrNull = cache(async (): Promise<string[] | null> => {
  try {
    return await lookUpHeadClientIds(await createClient())
  } catch (e) {
    // createClient() sits outside lookUpHeadClientIds's own try/catch (no request scope, cookies() throwing).
    console.warn('[head-sa] head client lookup failed; using own scope only', { error: e })
    return null
  }
})

export const getHeadClientIds = cache(async (): Promise<string[]> => (await getHeadClientIdsOrNull()) ?? [])

// THROWS on a failed read. A head client can own well over PostgREST's 1,000-row response cap
// (McDonald's alone is 223 detachments today), so the read is paged (fetchAllRows appends the
// unique `id` tiebreak) — a bare .in() would silently truncate and narrow the head's scope.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function readHeadDetachmentIds(supabase: any, clientIds: string[]): Promise<string[]> {
  const rows = await fetchAllRows<{ id: string }>(() =>
    supabase
      .from('detachments')
      .select('id')
      // wide-scope-ok: head clients (1-2 ids), not a detachment list
      .in('client_id', clientIds))
  return rows.map((r) => r.id)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadHeadDetachmentIds(supabase: any, clientIds: string[]): Promise<string[]> {
  if (clientIds.length === 0) return []
  try {
    return await readHeadDetachmentIds(supabase, clientIds)
  } catch (e) {
    console.warn('[head-sa] head detachments read threw; using own scope only', { error: e })
    return []
  }
}

type StoreRow = {
  id: string; name: string; client_id: string | null; detachment_id: string | null
  clients: { id: string; name: string } | null
  detachments?: { client_id: string | null; clients: { id: string; name: string } | null } | null
}
const STORE_COLS = 'id, name, client_id, detachment_id, clients(id, name), detachments(client_id, clients(id, name))'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadHeadStores(supabase: any, clientIds: string[]): Promise<HeadStore[]> {
  if (clientIds.length === 0) return []
  let direct: StoreRow[] = []
  let viaDet: StoreRow[] = []
  try {
    // Paged (unique `id` tiebreak): a head client's stores can pass the 1,000-row response cap.
    direct = await fetchAllRows<StoreRow>(() =>
      supabase
        .from('stores')
        .select(STORE_COLS)
        // wide-scope-ok: head clients (1-2 ids)
        .in('client_id', clientIds))
    // The throwing read, not loadHeadDetachmentIds: a failed detachment read must fail the WHOLE
    // result to [] (own scope), never degrade to the direct-only stores — "never a partial set".
    const detIds = await readHeadDetachmentIds(supabase, clientIds)
    // selectAllInChunks chunks the id list AND pages each chunk via fetchAllRows (unique `id`
    // tiebreak), and THROWS on a failed chunk — caught below so a partial set never escapes.
    viaDet = await selectAllInChunks<StoreRow>(detIds, (chunk: string[]) =>
      supabase.from('stores').select(STORE_COLS).in('detachment_id', chunk))
  } catch (e) {
    console.warn('[head-sa] head stores (by detachment) failed; using own scope only', { error: e })
    return []
  }
  const out = new Map<string, HeadStore>()
  // A store reached only through a headed detachment counts only when it names no client of its own:
  // the store's own client wins (the same precedence guard_uirs.client_id uses, 20261008150200), so a
  // client-B store parked under a client-A detachment never joins a head-of-A's scope.
  const viaDetClientless = viaDet.filter((s) => s.client_id == null)
  for (const s of [...direct, ...viaDetClientless]) {
    if (out.has(s.id)) continue
    const client = s.clients ?? s.detachments?.clients ?? null
    out.set(s.id, { id: s.id, name: s.name, clientId: client?.id ?? null, clientName: client?.name ?? null, detachmentId: s.detachment_id ?? null })
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}
