import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { runSender } from '../sender'
import { makeEnv, STORE } from './sender-fakes'

beforeEach(() => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** A queued row; `change` runs between the claim and `begin_attempt` (the race window) or before the run. */
async function scenario(opts: { when: 'before' | 'during'; change: (env: Awaited<ReturnType<typeof makeEnv>>) => void; row?: Record<string, unknown> }) {
  const env = await makeEnv()
  env.db.addUir('u1', opts.row ?? {})
  if (opts.when === 'before') opts.change(env)
  else env.db.beforeBegin = () => opts.change(env)
  const report = await runSender({ nowIso: env.clock.iso(), deps: env.deps() })
  return { env, report }
}

function expectNothingPosted(env: Awaited<ReturnType<typeof makeEnv>>, report: { posts: number; dropped: number }, states: string[]) {
  expect(report.posts).toBe(0)
  expect(env.form.posts).toHaveLength(0)
  expect(env.db.attempts).toHaveLength(0)
  expect(report.dropped).toBe(1)
  expect(states).toContain(env.db.row('u1').state)
  expect(env.db.receipts.size).toBe(0)
}

describe('changes between classify and POST: begin_attempt refuses, nothing is posted', () => {
  it('rejected by an SA', async () => {
    const { env, report } = await scenario({
      when: 'during',
      change: (e) => {
        e.db.guards.get('u1')!.review_status = 'rejected'
        Object.assign(e.db.row('u1'), { state: 'not_eligible', claim_id: null })
      },
    })
    expectNothingPosted(env, report, ['not_eligible'])
  })

  it('deleted', async () => {
    const { env, report } = await scenario({
      when: 'during',
      change: (e) => {
        e.db.guards.get('u1')!.deleted_at = '2026-11-12T04:00:00.000Z'
        Object.assign(e.db.row('u1'), { state: 'not_eligible', claim_id: null })
      },
    })
    expectNothingPosted(env, report, ['not_eligible'])
  })

  it('deleted while the row still says sending: the guard check in begin_attempt refuses', async () => {
    const { env, report } = await scenario({ when: 'during', change: (e) => (e.db.guards.get('u1')!.deleted_at = '2026-11-12T04:00:00.000Z') })
    expectNothingPosted(env, report, ['received'])
  })

  it('reclassified (colour/type changed: the trigger bumps input_rev and returns it to received)', async () => {
    const { env, report } = await scenario({
      when: 'during',
      change: (e) => Object.assign(e.db.row('u1'), { state: 'received', input_rev: 2, claim_id: null }),
    })
    expectNothingPosted(env, report, ['received'])
  })

  it('text edited (narrative changed after the claim)', async () => {
    const { env, report } = await scenario({
      when: 'during',
      change: (e) => Object.assign(e.db.row('u1'), { input_rev: 2 }),
    })
    expectNothingPosted(env, report, ['sending', 'received'])
  })

  it('store edited after classify: the live store hash no longer matches the stored one', async () => {
    const { env, report } = await scenario({
      when: 'before',
      change: (e) => (e.db.facts.get('u1')!.store = { ...STORE, rgmName: 'New Manager' }),
    })
    expectNothingPosted(env, report, ['received'])
  })

  it('store edited while the sender was building the payload', async () => {
    const { env, report } = await scenario({
      when: 'during',
      change: (e) => (e.db.row('u1').store_hash = 'a-newer-store-hash'),
    })
    expectNothingPosted(env, report, ['received'])
  })

  it('mapping edited (mapping version bumped; the row was prepared under the old one)', async () => {
    const { env, report } = await scenario({ when: 'during', change: (e) => (e.db.mappingVersion = 2) })
    expectNothingPosted(env, report, ['received'])
  })

  it("SA changed the status choice (input_rev bumped, row back to received)", async () => {
    const { env, report } = await scenario({
      when: 'during',
      change: (e) => Object.assign(e.db.row('u1'), { state: 'received', input_rev: 2, mcdo_status: 'CASE CLOSED', status_source: 'sa', claim_id: null }),
    })
    expectNothingPosted(env, report, ['received'])
  })

  it('chain generation bumped after queueing (a chain member was added or held)', async () => {
    const { env, report } = await scenario({
      when: 'during',
      row: { chain_group: 'det|red|CCTV down', chain_generation: 1 },
      change: (e) => e.db.chainDirty.set('det|red|CCTV down', 5),
    })
    expectNothingPosted(env, report, ['received'])
  })

  it('definition re-approved with a different hash after the form was read', async () => {
    const { env, report } = await scenario({ when: 'during', change: (e) => (e.db.targets[0]!.approved_hash = 'another-approved-hash') })
    expectNothingPosted(env, report, ['received'])
  })

  it('sending paused by an admin after the claim: the row is kept queued, not re-classified', async () => {
    const { env, report } = await scenario({ when: 'during', change: (e) => (e.db.settings.send_paused_at = '2026-11-12T04:08:00.000Z') })
    expectNothingPosted(env, report, ['queued'])
    expect(env.db.row('u1').claim_id).toBeNull()
  })

  it('an earlier repeat in the chain appeared: the row goes back to the classifier', async () => {
    const env = await makeEnv()
    env.db.addUir('later', { chain_group: 'g', chain_generation: 1, incident_day: '2026-11-05' })
    env.db.addUir('earlier', { chain_group: 'g', chain_generation: 1, incident_day: '2026-11-03', state: 'sent', response_id: '7', sent_at: '2026-11-04T01:00:00.000Z' })
    const report = await runSender({ nowIso: env.clock.iso(), deps: env.deps() })
    expect(report.posts).toBe(0)
    expect(env.db.row('later').state).toBe('received')
    // the stale chain decision must be recomputed, not trusted again on the next run
    expect(env.db.chainDirty.get('g') ?? 0).toBeGreaterThan(0)
  })

  it('a claimed row on a franchise post is never dispatched', async () => {
    const env = await makeEnv()
    env.db.addUir('u1', {}, { franchise: true })
    const report = await runSender({ nowIso: env.clock.iso(), deps: env.deps() })
    expect(report.posts).toBe(0)
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.attempts).toHaveLength(0)
    expect(env.db.row('u1')).toMatchObject({ state: 'skipped_franchise', claim_id: null, claimed_at: null })
  })

  it('a roving report whose picked store left the list after it was queued is held, never posted', async () => {
    // failure caught: a report sent to a store the admin just removed from the post's list (the post-claim facts re-read decides)
    const { env, report } = await scenario({
      when: 'before',
      change: (e) => {
        const f = e.db.facts.get('u1')!
        f.store = null
        f.roving = { pickedStoreId: null }
      },
    })
    expect(report.posts).toBe(0)
    expect(env.form.posts).toHaveLength(0)
    expect(env.db.attempts).toHaveLength(0)
    expect(env.db.row('u1')).toMatchObject({ state: 'held', hold_reasons: ['no_roving_pick'] })
  })

  it('an unchanged row does go out (control)', async () => {
    const { env, report } = await scenario({ when: 'during', change: () => {} })
    expect(report.posts).toBe(1)
    expect(env.db.row('u1').state).toBe('sent')
  })
})
