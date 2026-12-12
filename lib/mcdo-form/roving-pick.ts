import 'server-only'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

// The pick screens' core (Held-tab batch, UIR page): which stores a roving report may be sent to, and the save through the one
// compare-and-set RPC (`mcdo_set_uir_store`, migration 20261228100200). The RPC owns every decision (the pair is on the post's list,
// the report is not locked, the stored value is what the caller saw); this file only reads the options and maps the answers.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

export type RovingStoreOption = { id: string; code: string; name: string }

export type RovingOptions = {
  /** The report's effective post (its own `detachment_id`, else its site's). */
  postId: string
  /** The post's listed stores: open ones, plus the effective pick when it has since closed (so the select can show it). */
  options: RovingStoreOption[]
  /** The EFFECTIVE pick: the stored value only while it is on the post's list (the SQL `mcdo_effective_pick`), else null. */
  picked: string | null
  /** The RAW stored value, whether or not it is still on the list. This is what the pick RPC compares (`p_expected`): a report whose store
   *  was removed from the list reads `picked: null` but is only re-pickable with `expected = stored`. */
  stored: string | null
}

export type PickUir = { id: string; detachment_id: string | null; store_id: string | null; mcdo_store_id: string | null }

/**
 * Pick options for the reports that sit on a ROVING post (recon classification `roving`); every other report has no entry. Session client:
 * the recon table, the list and the store master are readable by `authenticated`. Reads are chunked (h12) and paged.
 */
export async function loadRovingOptions(supabase: Db, uirs: PickUir[]): Promise<Map<string, RovingOptions>> {
  const out = new Map<string, RovingOptions>()
  if (uirs.length === 0) return out

  // Effective post = coalesce(uir.detachment_id, its site's detachment): the same rule as the sender and the SQL.
  const needSite = [...new Set(uirs.filter((u) => !u.detachment_id && u.store_id).map((u) => u.store_id as string))]
  const siteDet = new Map<string, string | null>()
  if (needSite.length > 0) {
    const sites = await selectAllInChunks<{ id: string; detachment_id: string | null }>(needSite, (chunk) =>
      supabase.from('stores').select('id, detachment_id').in('id', chunk))
    for (const s of sites) siteDet.set(s.id, s.detachment_id)
  }
  const postOf = (u: PickUir): string | null => u.detachment_id ?? (u.store_id ? (siteDet.get(u.store_id) ?? null) : null)

  const posts = [...new Set(uirs.map(postOf).filter((p): p is string => !!p))]
  if (posts.length === 0) return out
  const recon = await selectAllInChunks<{ detachment_id: string; classification: string }>(
    posts,
    (chunk) => supabase.from('mcdo_detachment_recon').select('detachment_id, classification').in('detachment_id', chunk),
    { tiebreak: 'detachment_id' },
  )
  const roving = [...new Set(recon.filter((r) => r.classification === 'roving').map((r) => r.detachment_id))]
  if (roving.length === 0) return out

  const listed = await selectAllInChunks<{ detachment_id: string; mcdo_store_id: string }>(
    roving,
    (chunk) => supabase.from('mcdo_roving_stores').select('detachment_id, mcdo_store_id').in('detachment_id', chunk),
    { tiebreak: ['detachment_id', 'mcdo_store_id'] },
  )
  const storeIds = [...new Set(listed.map((l) => l.mcdo_store_id))]
  const stores = new Map<string, RovingStoreOption & { closed: boolean }>()
  if (storeIds.length > 0) {
    const rows = await selectAllInChunks<{ id: string; store_code: string | null; store_name: string | null; closed_at: string | null }>(
      storeIds,
      (chunk) => supabase.from('mcdo_stores').select('id, store_code, store_name, closed_at').in('id', chunk),
      { tiebreak: 'id' },
    )
    for (const r of rows) stores.set(r.id, { id: r.id, code: r.store_code ?? '', name: r.store_name ?? '', closed: r.closed_at != null })
  }
  const listByPost = new Map<string, string[]>()
  for (const l of listed) {
    const arr = listByPost.get(l.detachment_id) ?? []
    arr.push(l.mcdo_store_id)
    listByPost.set(l.detachment_id, arr)
  }

  const rovingSet = new Set(roving)
  for (const u of uirs) {
    const post = postOf(u)
    if (!post || !rovingSet.has(post)) continue
    const onList = listByPost.get(post) ?? []
    const picked = u.mcdo_store_id && onList.includes(u.mcdo_store_id) ? u.mcdo_store_id : null
    const options = onList
      .map((id) => stores.get(id))
      .filter((s): s is RovingStoreOption & { closed: boolean } => !!s && (!s.closed || s.id === picked))
      .map(({ id, code, name }) => ({ id, code, name }))
      .sort((a, b) => a.code.localeCompare(b.code) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    out.set(u.id, { postId: post, options, picked, stored: u.mcdo_store_id ?? null })
  }
  return out
}

export type PickItem = { uirId: string; expected: string | null; storeId: string | null }
export type PickOutcome = 'saved' | 'stale' | 'refused' | 'failed'
export type SavePicksResult = {
  saved: number
  stale: number
  refused: number
  failed: number
  /** One entry per item, in order. */
  outcomes: Array<{ uirId: string; outcome: PickOutcome; answer: string }>
}

/**
 * One `mcdo_set_uir_store` call per item (service-role client; the caller proved scope and role first). `ok` -> saved, `stale` / `missing` ->
 * stale, `not_roving` / `not_on_list` / `locked` -> refused, an RPC error -> failed (logs the code only, never the message).
 */
export async function savePicksCore(admin: Db, actorId: string, items: PickItem[]): Promise<SavePicksResult> {
  const res: SavePicksResult = { saved: 0, stale: 0, refused: 0, failed: 0, outcomes: [] }
  for (const it of items) {
    const { data, error } = await admin.rpc('mcdo_set_uir_store', {
      p_uir_id: it.uirId, p_expected: it.expected, p_store_id: it.storeId, p_actor: actorId,
    })
    let outcome: PickOutcome
    const answer = typeof data === 'string' ? data : 'error'
    if (error || typeof data !== 'string') {
      console.error('[mcdo-form] pick rpc failed', { uirId: it.uirId, code: typeof error?.code === 'string' ? error.code : undefined })
      outcome = 'failed'
    } else if (answer === 'ok') outcome = 'saved'
    else if (answer === 'stale' || answer === 'missing') outcome = 'stale'
    else if (answer === 'not_roving' || answer === 'not_on_list' || answer === 'locked') outcome = 'refused'
    else {
      console.error('[mcdo-form] pick rpc unknown answer', { uirId: it.uirId })
      outcome = 'failed'
    }
    res[outcome] += 1
    res.outcomes.push({ uirId: it.uirId, outcome, answer })
  }
  return res
}
