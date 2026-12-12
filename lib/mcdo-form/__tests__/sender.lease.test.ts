import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { runSender } from '../sender'
import { makeEnv } from './sender-fakes'

beforeEach(() => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('sender lease', () => {
  it('two concurrent runs: one gets lease_busy and every UIR is posted exactly once', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    env.db.addUir('u2', { filed_at: '2026-11-03T16:00:00.000Z' })
    let n = 0
    const mk = (tag: string) => runSender({ nowIso: env.clock.iso(), deps: env.deps({ newId: () => `${tag}-${++n}` }) })
    const [a, b] = await Promise.all([mk('a'), mk('b')])
    const busy = [a, b].filter((r) => r.reason === 'lease_busy')
    expect(busy).toHaveLength(1)
    expect([a, b].reduce((s, r) => s + r.posts, 0)).toBe(2)
    expect(env.form.posts).toHaveLength(2)
    expect(env.db.attempts).toHaveLength(2)
    expect(busy[0]!.posts).toBe(0)
    // the loser must not release the winner's lease before the winner is done
    expect(env.db.rpcCount('mcdo_send_lease_release')).toBe(1)
  })

  it('a lease held by someone else and not expired blocks the run; an expired one does not', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    env.db.settings.lease_owner = 'other'
    env.db.settings.lease_expires_at = new Date(env.clock.ms + 60_000).toISOString()
    expect((await runSender({ nowIso: env.clock.iso(), deps: env.deps() })).reason).toBe('lease_busy')
    expect(env.form.fetchImpl).not.toHaveBeenCalled()
    env.clock.advance(61_000)
    expect((await runSender({ nowIso: env.clock.iso(), deps: env.deps() })).sent).toBe(1)
  })

  it('renew returning false before a POST: no claim, no POST, no further write, lease_lost', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    // renews: after recover (1), before the AI step (2), before the form read (3), before the first POST (4)
    env.db.loseLeaseAtRenew = 4
    const r = await runSender({ nowIso: env.clock.iso(), deps: env.deps() })
    expect(r.reason).toBe('lease_lost')
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.rpcCount('mcdo_send_claim')).toBe(0)
    expect(env.db.rpcLog.at(-1)!.fn).toBe('mcdo_send_lease_renew')
    expect(env.db.row('u1').state).toBe('queued')
  })

  it('renew returning false after the first POST: the second row is never claimed and nothing is written after', async () => {
    const env = await makeEnv()
    env.db.addUir('u1')
    env.db.addUir('u2', { filed_at: '2026-11-03T16:00:00.000Z' })
    env.db.loseLeaseAtRenew = 5
    const r = await runSender({ nowIso: env.clock.iso(), deps: env.deps() })
    expect(r.reason).toBe('lease_lost')
    expect(r.posts).toBe(1)
    expect(env.db.row('u1').state).toBe('sent')
    expect(env.db.row('u2').state).toBe('queued')
    expect(env.db.rpcLog.at(-1)!.fn).toBe('mcdo_send_lease_renew')
    expect(env.db.rpcCount('mcdo_send_lease_release')).toBe(0)
  })

  it('the lease is renewed before every POST', async () => {
    const env = await makeEnv()
    for (let i = 0; i < 3; i++) env.db.addUir(`u${i}`, { filed_at: `2026-11-03T15:0${i}:00.000Z` })
    await runSender({ nowIso: env.clock.iso(), deps: env.deps() })
    const fns = env.db.rpcLog.map((c) => c.fn)
    let lastRenew = -1
    for (const [i, fn] of fns.entries()) {
      if (fn === 'mcdo_send_lease_renew') lastRenew = i
      if (fn === 'mcdo_send_claim') expect(lastRenew).toBe(i - 1)
    }
    expect(env.form.posts).toHaveLength(3)
  })

  it('a failing lease RPC surfaces as an error (the cron records a failure)', async () => {
    const env = await makeEnv()
    env.db.failRpc.set('mcdo_send_lease_acquire', 1)
    await expect(runSender({ nowIso: env.clock.iso(), deps: env.deps() })).rejects.toThrow('mcdo-form rpc failed')
  })
})
