import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { ensureMcdoUirsRequired } from './mcdo-uirs-required.mjs'

// LOCAL ONLY: writes with the service role, same guard as the other e2e seeds.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url)) throw new Error(`temp-out-embed e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

export const DETACHMENT_NAME = 'E2E-TOUT Embed Store'
export const GUARD_NAME = 'E2E-TOUT Synthetic Guard'

type Res = { error: { message: string } | null }

// One temp_out_guards row on one throwaway (clientless) detachment. The Stores page only loads temp-out rows when a client
// named 'McDonalds' exists (page.tsx), so that client is created when the database has none; a client created here is left
// in place on purpose (store-groups.spec.ts also keys on it, and deleting it from under a parallel worker is the worse trade).
// Rows are spec-owned by id; names are E2E-TOUT so a killed run's leftovers are swept by the next one.
export async function seedTempOutEmbed() {
  const s = db()
  const detachmentId = randomUUID()
  const tempOutId = randomUUID()

  async function cleanup() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    // Rows first: deleting the detachment first would only null their detachment_id (ON DELETE SET NULL).
    ok('delete temp-out rows', await s.from('temp_out_guards').delete().like('guard_name', 'E2E-TOUT %'))
    ok('delete detachments', await s.from('detachments').delete().like('name', 'E2E-TOUT %'))
    if (errs.length) throw new Error(`temp-out-embed e2e cleanup failed: ${errs.join('; ')}`)
  }

  await cleanup()
  try {
    const client = await s.from('clients').select('id').eq('name', 'McDonalds').maybeSingle()
    if (client.error) throw new Error(`client lookup: ${client.error.message}`)
    if (!client.data) {
      const made = await s.from('clients').insert({ name: 'McDonalds' }).select('id').single()
      if (made.error) throw new Error(`create client: ${made.error.message}`)
      ensureMcdoUirsRequired(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '', made.data.id) // a client created here is OFF too (the trigger), as production has it ON
    }
    // detachments.area is NOT NULL; status 'operational' is an active status.
    const det = await s.from('detachments').insert({ id: detachmentId, name: DETACHMENT_NAME, status: 'operational', area: 'NCR', city: 'Manila' })
    if (det.error) throw new Error(`detachment: ${det.error.message}`)
    const row = await s.from('temp_out_guards').insert({ id: tempOutId, detachment_id: detachmentId, guard_name: GUARD_NAME, reason: 'E2E embed check' })
    if (row.error) throw new Error(`temp_out_guards: ${row.error.message}`)
    return { detachmentId, tempOutId, cleanup }
  } catch (e) {
    try { await cleanup() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
