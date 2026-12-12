// lib/doc201/sa-grouping-server.ts
//
// Server side of the Overview's "one row per SA" grouping (see sa-grouping.ts): which detachments are chain stores, and which (client, SA)
// group each belongs to. Keyed on `clients.gapless_store_groups`, never on client names. The SA key and label come from the ONE existing
// helper (loadSaBuckets -> RPC store_group_sa_keys + lib/store-groups/sa-label.ts), not recomputed here. Reads go through the CALLER's client
// (RLS applies). No 'use server': not an entry point; its callers are the Overview's server components, which the page already gates.
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadSaBuckets } from '@/lib/store-groups/sa-buckets'
import type { SaGroupInfo, SaGroupMap } from './sa-grouping'

export interface ChainSaGroups {
  groups: SaGroupMap
  /** True when the clients / detachments read or the SA keys failed: callers keep the flat list and say so. */
  error: boolean
}

const NONE: ChainSaGroups = { groups: {}, error: false }

/** Pure: stitch the chain detachments and their SA buckets into the plain map the client island reads. */
export function buildChainSaGroups(
  chainDetachments: ReadonlyArray<{ id: string; client_id: string }>,
  clientNames: ReadonlyMap<string, string>,
  buckets: ReadonlyMap<string, { saKey: string; saName: string }>,
): SaGroupMap {
  const out: Record<string, SaGroupInfo> = {}
  for (const d of chainDetachments) {
    const b = buckets.get(d.id)
    // A detachment the SA RPC did not return (RLS) stays a normal flat row rather than guessing a bucket.
    if (!b) continue
    out[d.id] = { key: `sa:${d.client_id}:${b.saKey}`, label: `${clientNames.get(d.client_id) ?? 'Chain stores'} · ${b.saName}` }
  }
  return out
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadChainSaGroups(supabase: any): Promise<ChainSaGroups> {
  try {
    const { data: clients, error } = await supabase.from('clients').select('id, name').eq('gapless_store_groups', true)
    if (error) throw error
    const chainClients = (clients ?? []) as Array<{ id: string; name: string | null }>
    if (chainClients.length === 0) return NONE
    const chain: Array<{ id: string; client_id: string }> = []
    for (const c of chainClients) {
      chain.push(...await fetchAllRows<{ id: string; client_id: string }>(
        () => supabase.from('detachments').select('id, client_id').eq('client_id', c.id),
      ))
    }
    if (chain.length === 0) return NONE
    const { buckets, error: bucketError } = await loadSaBuckets(supabase, chain.map((d) => d.id))
    if (bucketError) {
      console.error('[doc201] loadChainSaGroups: SA keys could not be loaded')
      return { groups: {}, error: true }
    }
    return {
      groups: buildChainSaGroups(chain, new Map(chainClients.map((c) => [c.id, c.name ?? 'Chain stores'])), buckets),
      error: false,
    }
  } catch (error) {
    console.error('[doc201] loadChainSaGroups', { error })
    return { groups: {}, error: true }
  }
}
