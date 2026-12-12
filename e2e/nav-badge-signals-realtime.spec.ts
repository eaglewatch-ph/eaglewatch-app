// e2e/nav-badge-signals-realtime.spec.ts
//
// Realtime DELIVERY proof for the nav badge feed (public.nav_badge_signals, migration 20261010110000) on the
// local stack — the pgTAP file proves WHAT is appended, this proves WHO receives it: realtime evaluates the
// table's RLS policy (public.is_admin()) per subscriber, so an admin's channel gets the INSERT and a non-admin's
// gets nothing. Node only: no page, just supabase-js sockets, so a miss is not a rendering timeout.
//
// Imports the shared fixture (e2e/fixtures/test.ts, added by the streaming follow-ups PR). This spec has no page
// of its own: it does not use the admin storage state either.
//
// The "non-admin" is the seeded supervisor (roles: supervisor). Rows it creates are all synthetic and removed in
// `finally`: one throwaway employee (flipped into the out-guard set) and one throwaway auth user (a signup).
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import { test, expect } from './fixtures/test'

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY
const PASSWORD = process.env.E2E_TEST_PASSWORD
const ADMIN_EMAIL = process.env.E2E_TEST_ADMIN_EMAIL
const NON_ADMIN_EMAIL = process.env.E2E_TEST_SUPERVISOR_EMAIL

const NEGATIVE_WAIT_MS = 5_000

type Key = 'pendingUsers' | 'outGuards'
type Listener = { events: Array<{ key: string }>; channel: RealtimeChannel; client: SupabaseClient }

// NOTE: the sign-outs below are scope 'local'. The default (global) revokes EVERY session of that user, including the
// admin browser session in e2e/.auth/admin.json that every other spec (and a parallel worker) is using.

/** Sign in, apply the session token to the realtime socket BEFORE subscribing (as the badge does), resolve once joined. */
async function listen(email: string, key: Key): Promise<Listener> {
  const client = createClient(URL!, ANON!, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await client.auth.signInWithPassword({ email, password: PASSWORD! })
  expect(error, `sign-in as ${email}`).toBeNull()
  await client.realtime.setAuth(data.session!.access_token)
  const events: Array<{ key: string }> = []
  const channel = client.channel(`e2e-nav-signals-${key}-${Math.random().toString(36).slice(2)}`)
  channel.on(
    'postgres_changes',
    // Unfiltered + key match in the callback, exactly as LiveCountBadge subscribes.
    { event: 'INSERT', schema: 'public', table: 'nav_badge_signals' },
    (payload) => { const k = (payload.new as { key: string }).key; if (k === key) events.push({ key: k }) },
  )
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`channel for ${email}/${key} did not reach SUBSCRIBED`)), 15_000)
    channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') { clearTimeout(t); resolve() }
      else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') { clearTimeout(t); reject(new Error(`${email}/${key}: ${status}`)) }
    })
  })
  return { events, channel, client }
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return cond()
}

test.describe('nav_badge_signals realtime delivery', () => {
  // Fail loudly, never skip: CI always provides this env, so a missing one is a broken run, and a skip would pass
  // while proving nothing.
  test.beforeAll(() => {
    const missing = Object.entries({
      NEXT_PUBLIC_SUPABASE_URL: URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE,
      E2E_TEST_PASSWORD: PASSWORD,
      E2E_TEST_ADMIN_EMAIL: ADMIN_EMAIL,
      E2E_TEST_SUPERVISOR_EMAIL: NON_ADMIN_EMAIL,
    }).filter(([, v]) => !v).map(([k]) => k)
    if (missing.length) throw new Error(`missing env ${missing.join(', ')} — load the local e2e Supabase env (e2e/fixtures/test-env.sh)`)
  })

  test('an admin receives an outGuards signal; a non-admin receives nothing within 5 s', async () => {
    const service = createClient(URL!, SERVICE!, { auth: { persistSession: false } })
    const listeners: Listener[] = []
    let employeeId: string | null = null
    try {
      const admin = await listen(ADMIN_EMAIL!, 'outGuards')
      const nonAdmin = await listen(NON_ADMIN_EMAIL!, 'outGuards')
      listeners.push(admin, nonAdmin)

      // A throwaway guard, flipped INTO the out-guard set: the real trigger path, not a hand-inserted signal row.
      const ins = await service.from('employees')
        .insert({ employee_type: 'guard', status: 'on_duty', full_name: `E2E Signal Fixture ${Date.now()}` })
        .select('id').single()
      expect(ins.error).toBeNull()
      employeeId = ins.data!.id as string
      expect(admin.events, 'inserting an on_duty employee is not a signal').toHaveLength(0)

      const upd = await service.from('employees').update({ status: 'suspended' }).eq('id', employeeId)
      expect(upd.error).toBeNull()

      expect(await until(() => admin.events.length > 0, 10_000), 'the admin receives the outGuards signal').toBe(true)
      expect(admin.events[0].key).toBe('outGuards')
      // The non-admin got the same INSERT from the same WAL; RLS must have dropped it. Give it the full window.
      await new Promise((r) => setTimeout(r, NEGATIVE_WAIT_MS))
      expect(nonAdmin.events, 'the non-admin receives nothing').toHaveLength(0)
    } finally {
      if (employeeId) await service.from('employees').delete().eq('id', employeeId)
      for (const l of listeners) { await l.client.removeChannel(l.channel); await l.client.auth.signOut({ scope: 'local' }) }
    }
  })

  test('pendingUsers: a signup signals the admin, a heartbeat does not, a non-admin hears nothing', async () => {
    const service = createClient(URL!, SERVICE!, { auth: { persistSession: false } })
    const listeners: Listener[] = []
    let userId: string | null = null
    try {
      const admin = await listen(ADMIN_EMAIL!, 'pendingUsers')
      const nonAdmin = await listen(NON_ADMIN_EMAIL!, 'pendingUsers')
      listeners.push(admin, nonAdmin)

      // Heartbeat: the very write that used to wake every admin's badge.
      const beat = await service.from('profiles').update({ last_seen_at: new Date().toISOString() }).eq('email', ADMIN_EMAIL!)
      expect(beat.error).toBeNull()
      await new Promise((r) => setTimeout(r, 2_000))
      expect(admin.events, 'a heartbeat is not a signal').toHaveLength(0)

      const created = await service.auth.admin.createUser({
        email: `e2e-signal-${Date.now()}@eaglewatch.test`, password: PASSWORD!, email_confirm: true,
      })
      expect(created.error).toBeNull()
      userId = created.data.user!.id

      expect(await until(() => admin.events.length > 0, 10_000), 'the admin receives the pendingUsers signal').toBe(true)
      expect(admin.events[0].key).toBe('pendingUsers')
      await new Promise((r) => setTimeout(r, NEGATIVE_WAIT_MS))
      expect(nonAdmin.events, 'the non-admin receives nothing').toHaveLength(0)
    } finally {
      if (userId) await service.auth.admin.deleteUser(userId)
      for (const l of listeners) { await l.client.removeChannel(l.channel); await l.client.auth.signOut({ scope: 'local' }) }
    }
  })
})
