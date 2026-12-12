// lib/doc201/compiled-list-title-server.ts
//
// Server side of the compiled list's title (see compiled-list-title.ts): reads ONLY the chosen detachments, works out which of them are chain
// stores and which SA group each belongs to, and returns the title. The grouping is the Overview's own (`clients.gapless_store_groups` +
// loadSaBuckets -> buildChainSaGroups), so the PDF title agrees with the SA-group row the user clicked. Reads go through the CALLER's client
// (RLS applies). Any failure degrades to the "N detachments" title: a title is a nicety, never a 500 and never URL text.
import { loadSaBuckets } from '@/lib/store-groups/sa-buckets'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { compiledListTitle, detachmentCountTitle } from './compiled-list-title'
import { buildChainSaGroups } from './sa-grouping-server'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadCompiledListTitle(supabase: any, detachmentIds: readonly string[]): Promise<string> {
  const ids = [...detachmentIds]
  try {
    const [clientsRes, dets] = await Promise.all([
      supabase.from('clients').select('id, name').eq('gapless_store_groups', true),
      selectAllInChunks<{ id: string; name: string | null; client_id: string }>(ids, (chunk) =>
        supabase.from('detachments').select('id, name, client_id').in('id', chunk)),
    ])
    if (clientsRes.error) throw clientsRes.error
    const chainClients = (clientsRes.data ?? []) as Array<{ id: string; name: string | null }>
    const chainIds = new Set(chainClients.map((c) => c.id))
    const chain = dets.filter((d) => chainIds.has(d.client_id)).map((d) => ({ id: d.id, client_id: d.client_id }))
    let groups = {}
    if (chain.length > 0) {
      const { buckets, error } = await loadSaBuckets(supabase, chain.map((d) => d.id))
      if (error) throw new Error(error)
      groups = buildChainSaGroups(chain, new Map(chainClients.map((c) => [c.id, c.name ?? 'Chain stores'])), buckets)
    }
    return compiledListTitle(ids, groups, new Map(dets.filter((d) => d.name).map((d) => [d.id, d.name as string])))
  } catch (error) {
    console.error('[doc201] loadCompiledListTitle', { error })
    return detachmentCountTitle(ids.length)
  }
}
