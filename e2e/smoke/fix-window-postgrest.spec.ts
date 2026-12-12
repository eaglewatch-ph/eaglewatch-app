// Pipeline E2E smoke: the sound-off fix-window `or=` logic tree (lib/sa-payroll/corrections/fix-window.ts) is accepted and evaluated by the REAL PostgREST + Postgres of
// the dedicated verify stack. The unit tests only run it against a hand-written fake; if the quoted `not.match."<regex>"` arm were rejected (400) or the regex failed to
// compile in Postgres, every SA payroll queue pill and every DMC fixes card would go "unavailable". Runs on every verify, no browser or app server involved.
//
// The query is the shape loadAppliedFixCounts (applied-counts.ts) and loadCorrectionsList (history.ts) send: from('sa_soundoff_corrections').select(...) + withFixWindow(...), with the
// REAL helpers imported from lib/ (fix-window.ts is pure). Those two modules are `server-only` and cannot load outside Next, so the builder chain is repeated here, the filter is not.
// Writes: one throwaway SA, one sound-off and four corrections (synthetic, fixed ids, swept before and after). Local stack only (isLocalSupabaseUrl).
import { test, expect } from '../fixtures/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { fixWindowFor, withFixWindow } from '@/lib/sa-payroll/corrections/fix-window'
import { isLocalSupabaseUrl } from '../fixtures/local-url.mjs'

const SA_ID = 'e2c20000-0000-4000-8000-0000000000a1'
const SOUNDOFF_ID = 'e2c20000-0000-4000-8000-0000000000b1'
const ID = {
  inWindow: 'e2c20000-0000-4000-8000-0000000000d1',
  outOfWindow: 'e2c20000-0000-4000-8000-0000000000d2',
  malformed: 'e2c20000-0000-4000-8000-0000000000d3',
  missing: 'e2c20000-0000-4000-8000-0000000000d4',
}
// Snapshot instants (target_snapshot->>submitted_at) against the window of a 1-15 Oct 2026 period.
const SNAPSHOT: Record<keyof typeof ID, Record<string, unknown>> = {
  inWindow: { submitted_at: '2026-10-05T04:00:00.000Z' },
  outOfWindow: { submitted_at: '2020-01-01T00:00:00.000Z' },
  malformed: { submitted_at: '2026-13-01T00:00:00.000Z' },   // matches a loose 20*Z shape, sorts outside the bounds: must still be fetched
  missing: {},
}

function admin(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`[smoke] fix-window spec refuses non-local Supabase: ${url}`)
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('[smoke] missing env SUPABASE_SERVICE_ROLE_KEY (run through scripts/verify.mjs, which provides it)')
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

type Res = { error: { message: string } | null }

test('PostgREST accepts and evaluates the fix-window or= tree (status 200, right rows)', async () => {
  const s = admin()
  const w = fixWindowFor([{ start_date: '2026-10-01', end_date: '2026-10-15' }])!

  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    ok('delete corrections', await s.from('sa_soundoff_corrections').delete().eq('sa_id', SA_ID))
    ok('delete sound-off', await s.from('sa_soundoffs').delete().eq('sa_id', SA_ID))
    ok('delete SA', await s.from('employees').delete().eq('id', SA_ID))
    if (errs.length) throw new Error(`[smoke] fix-window cleanup failed: ${errs.join('; ')}`)
  }

  await purge()   // sweep leftovers from a killed run
  try {
    // requested_by / submitted_by are FKs to auth.users only: the seeded admin fixture login (verify-e2e-seed) is reused, nothing is created in auth.
    const adminEmail = process.env.E2E_TEST_ADMIN_EMAIL
    if (!adminEmail) throw new Error('[smoke] missing env E2E_TEST_ADMIN_EMAIL')
    const who = await s.from('profiles').select('id').eq('email', adminEmail).single()
    if (who.error) throw new Error(`[smoke] seeded admin lookup: ${who.error.message}`)
    const adminId = (who.data as { id: string }).id

    const sa = await s.from('employees').insert({ id: SA_ID, full_name: 'E2E Fix Window SA', employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-FW1' })
    if (sa.error) throw new Error(`[smoke] SA: ${sa.error.message}`)
    const so = await s.from('sa_soundoffs').insert({ id: SOUNDOFF_ID, sa_id: SA_ID, submitted_by: adminId, status: 'on_duty', shift: 'DS', type: 'start', submitted_at: '2026-10-05T04:00:00.000Z' })
    if (so.error) throw new Error(`[smoke] sound-off: ${so.error.message}`)
    const rows = (Object.keys(ID) as (keyof typeof ID)[]).map((k) => ({
      id: ID[k], sa_id: SA_ID, soundoff_id: SOUNDOFF_ID, kind: 'trash', reason: 'e2e fix-window', status: 'applied', requested_by: adminId, target_snapshot: SNAPSHOT[k],
    }))
    const ins = await s.from('sa_soundoff_corrections').insert(rows)
    if (ins.error) throw new Error(`[smoke] corrections: ${ins.error.message}`)

    // 1. loadAppliedFixCounts shape: applied + in(sa_id) + window.
    const counts = await withFixWindow(
      s.from('sa_soundoff_corrections').select('id, sa_id, target_snapshot, proposed_at, reviewer_proposed_at').eq('status', 'applied').in('sa_id', [SA_ID]), w)
    expect(counts.error, JSON.stringify(counts.error)).toBeNull()
    expect(counts.status).toBe(200)
    const got = (counts.data as { id: string }[]).map((r) => r.id).sort()
    // the window lets the in-window row through, never a row outside it, and never skips a malformed / missing instant (the reader must meet those and answer "unknown")
    expect(got).toEqual([ID.inWindow, ID.malformed, ID.missing].sort())

    // 2. loadCorrectionsList shape: one SA, window, ordered by requested_at then id.
    const list = await withFixWindow(
      s.from('sa_soundoff_corrections').select('id').eq('sa_id', SA_ID).order('requested_at', { ascending: false }).order('id'), w)
    expect(list.error, JSON.stringify(list.error)).toBeNull()
    expect(list.status).toBe(200)
    expect((list.data as { id: string }[]).map((r) => r.id).sort()).toEqual(got)
  } finally {
    await purge()
  }
})
