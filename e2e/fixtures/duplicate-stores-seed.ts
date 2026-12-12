import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './local-url.mjs'

// LOCAL ONLY — inserts throwaway detachments under a throwaway client, same guard as store-groups-seed.ts.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`duplicate-stores e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

export const CLIENT_NAME = 'E2E-DUP Client'
// NAME_B's tokens (e2e dup testville) are a strict subset of NAME_A's (e2e dup robinsons plaza mall testville), and the
// pair sits on one pin. The Dice score is 6/9 = 0.67, i.e. UNDER POSSIBLE_MIN_SCORE (0.8), so the matcher reaches the
// "Same name plus extra words" branch of lib/detachments/similar-names.ts rather than "Very similar name". A shorter
// NAME_A (one extra word) scores 6/7 = 0.86 and would take the Dice branch with different reason text.
export const NAME_A = 'E2E-DUP Robinsons Plaza Mall Testville'
export const NAME_B = 'E2E-DUP Testville'
const PIN = { latitude: 17.6272422, longitude: 121.7326898 }

type Res = { error: { message: string } | null }

export async function seedDuplicateStores() {
  const s = db()

  // Deleting the detachments cascades to their dismissals (detachment_duplicate_dismissals ON DELETE CASCADE).
  // Throws when any delete fails, so a dirty local DB is never reported as clean.
  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    ok('delete E2E-DUP detachments', await s.from('detachments').delete().like('name', 'E2E-DUP %'))
    ok('delete E2E-DUP client', await s.from('clients').delete().eq('name', CLIENT_NAME))
    if (errs.length) throw new Error(`duplicate-stores e2e cleanup failed: ${errs.join('; ')}`)
  }

  // Sweep leftovers from a killed run first.
  await purge()
  try {
    const client = await s.from('clients').insert({ name: CLIENT_NAME }).select('id').single()
    if (client.error) throw new Error(`client: ${client.error.message}`)
    // detachments.area is NOT NULL (002_master_lists.sql); status 'operational' is an active status.
    const row = (name: string) => ({ name, client_id: client.data.id, status: 'operational', area: 'NCR', city: 'Manila', ...PIN })
    const ins = await s.from('detachments').insert([row(NAME_A), row(NAME_B)]).select('id, name')
    if (ins.error) throw new Error(`detachments: ${ins.error.message}`)
    const byName = new Map((ins.data ?? []).map((r) => [r.name as string, r.id as string]))
    const aId = byName.get(NAME_A)
    const bId = byName.get(NAME_B)
    if (!aId || !bId) throw new Error(`detachments: expected both rows back, got ${[...byName.keys()].join(', ')}`)
    return { clientId: client.data.id as string, aId, bId, cleanup: purge }
  } catch (e) {
    // Seeding failed part-way: undo what was created, then surface the original error.
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
