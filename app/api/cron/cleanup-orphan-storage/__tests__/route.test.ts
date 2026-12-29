import { describe, it, expect, vi, beforeEach } from 'vitest'
// The orphan cleanup deletes storage objects for good, so the tests pin the ORDER of the protocol (recovery sweep -> pre-filter -> claim
// -> remove -> finish -> log) and that only names the claim call RETURNED ever reach storage.remove.
const h = vi.hoisted(() => ({
  rpc: vi.fn(), remove: vi.fn(), insert: vi.fn(), storageFrom: vi.fn(), from: vi.fn(), calls: [] as string[], removals: [] as Array<{ bucket: string; names: string[] }>,
  reg: { data: null as unknown, error: null as unknown },
  prune: { error: null as unknown, count: 0, cutoffs: [] as Array<[string, string]> },
}))
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) =>
    handler({
      rpc: (fn: string, args: unknown) => { h.calls.push(`rpc:${fn}`); return h.rpc(fn, args) },
      storage: { from: (bucket: string) => { h.storageFrom(bucket); return { remove: (p: string[]) => { h.calls.push('remove'); h.removals.push({ bucket, names: p }); return h.remove(p) } } } },
      from: (table: string) => {
        h.from(table)
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => h.reg,
          delete: () => ({ lt: async (col: string, value: string) => { h.prune.cutoffs.push([col, value]); return { error: h.prune.error, count: h.prune.count } } }),
          insert: (row: unknown) => { h.calls.push('log'); return h.insert(row) },
        }
        return chain
      },
    }, req),
}))
import { GET } from '../route'
import { pairWithThumbs, batchGroups, runOrphanRetirement, CLAIM_BATCH, STALE_SETTLE_MAX_PASSES } from '@/lib/storage/retire-orphans'

type Args = Record<string, unknown>
const run = () => GET(new Request('http://x/api/cron/cleanup-orphan-storage')) as unknown as Promise<Record<string, unknown>>
const row = (name: string, size = 10) => ({ name, size_bytes: size, created_at: '2026-09-01T00:00:00Z', folder: name.split('/')[0] })

interface World {
  stale?: string[]
  /** What the SECOND read of the photos stale list returns (after the settle moved something); default: the same list. */
  staleAfter?: string[]
  staleMovement?: string[]
  orphans?: ReturnType<typeof row>[]
  movementOrphans?: ReturnType<typeof row>[]
  videoOrphans?: ReturnType<typeof row>[]
  /** get_orphan_video_paths is not in the database yet (the API's answer for an unknown function). */
  videoPrefilterMissing?: boolean
  claim?: (names: string[]) => string[]
  claimError?: boolean
  /** Milliseconds the (mocked) clock advances while a claim rpc runs. */
  claimMs?: number
  finish?: (names: string[], removed: boolean[]) => number
  pruned?: number
  pruneError?: boolean
}
// The route passes no `now`, so the runner reads Date.now: tests that time a claim advance this clock from inside the rpc mock.
const clock = { t: 1_000_000 }
const withClock = async <T,>(fn: () => Promise<T>): Promise<T> => {
  clock.t = 1_000_000
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.t)
  try { return await fn() } finally { spy.mockRestore() }
}
const world = (w: World = {}) => {
  let photoReads = 0
  h.rpc.mockImplementation(async (fn: string, args: Args) => {
    switch (fn) {
      case 'storage_retire_stale_claims': {
        const mv = args.p_bucket === 'movement-documents'
        const list = args.p_bucket === 'videos' ? [] : mv ? w.staleMovement : ++photoReads > 1 && w.staleAfter ? w.staleAfter : w.stale
        return { data: (list ?? []).map((name) => ({ bucket_id: args.p_bucket, name })), error: null }
      }
      case 'get_orphan_storage_paths': return { data: w.orphans ?? [], error: null }
      case 'get_orphan_movement_document_paths': return { data: w.movementOrphans ?? [], error: null }
      case 'get_orphan_video_paths':
        return w.videoPrefilterMissing ? { data: null, error: { code: 'PGRST202', message: 'no function' } } : { data: w.videoOrphans ?? [], error: null }
      case 'storage_retire_claim':
        clock.t += w.claimMs ?? 0
        if (w.claimError) return { data: null, error: { message: 'claim denied' } }
        return { data: (w.claim ?? ((n: string[]) => n))(args.p_names as string[]), error: null }
      case 'storage_retire_finish': {
        const removed = args.p_removed as boolean[]
        return { data: (w.finish ?? (() => removed.filter(Boolean).length))(args.p_names as string[], removed), error: null }
      }
      case 'storage_retire_prune':
        return w.pruneError ? { data: null, error: { message: 'no prune' } } : { data: w.pruned ?? 0, error: null }
      default: throw new Error(`unexpected rpc ${fn}`)
    }
  })
}
const removeAll = () => h.remove.mockImplementation(async (p: string[]) => ({ data: p.map((name) => ({ name })), error: null }))
const callsTo = (fn: string) => h.rpc.mock.calls.filter((c) => c[0] === fn).map((c) => c[1] as Args)

beforeEach(() => {
  vi.clearAllMocks()
  h.calls.length = 0
  h.removals.length = 0
  h.insert.mockResolvedValue({ error: null })
  h.reg.data = { enabled: true }
  h.reg.error = null
  h.prune.error = null
  h.prune.count = 0
  h.prune.cutoffs.length = 0
})

describe('pairWithThumbs / batchGroups (F5)', () => {
  it('pairs every original with its thumbnail name, and a thumbnail candidate with its original, once', () => {
    expect(pairWithThumbs(['a/1.jpg', 'a/2.jpg.thumb.jpg', 'a/1.jpg.thumb.jpg'])).toEqual([
      ['a/1.jpg', 'a/1.jpg.thumb.jpg'],
      ['a/2.jpg', 'a/2.jpg.thumb.jpg'],
    ])
  })
  it('never splits a pair across batches and never exceeds 100 names', () => {
    const groups = pairWithThumbs(Array.from({ length: 120 }, (_, i) => `a/${i}.jpg`))
    const batches = batchGroups(groups)
    expect(batches.map((b) => b.length)).toEqual([100, 100, 40])
    for (const b of batches) {
      expect(b.length).toBeLessThanOrEqual(CLAIM_BATCH)
      for (const n of b.filter((x) => !x.endsWith('.thumb.jpg'))) expect(b).toContain(`${n}.thumb.jpg`)
    }
  })
})

describe('cleanup-orphan-storage route', () => {
  it('a quiet night: no candidates -> no claim, no remove, one zero log row, prune still runs', async () => {
    world()
    expect(await run()).toMatchObject({ candidates: 0, claimed: 0, deleted: 0, failures: [] })
    expect(h.calls).toEqual([
      'rpc:storage_retire_stale_claims', 'rpc:storage_retire_stale_claims', 'rpc:storage_retire_stale_claims', 'rpc:get_orphan_storage_paths', 'rpc:get_orphan_movement_document_paths',
      'rpc:get_orphan_video_paths', 'log', 'rpc:storage_retire_prune',
    ])
    expect(h.insert).toHaveBeenCalledWith({ folder: null, deleted_count: 0, deleted_bytes: 0 })
    expect(callsTo('get_orphan_storage_paths')).toEqual([{ limit_n: 5000 }])
    expect(callsTo('storage_retire_prune')).toEqual([{ p_days: 400 }])
  })

  it('claims in batches of at most 100 with each thumbnail beside its original, then removes ONLY the claimed names and finishes them', async () => {
    const orphans = Array.from({ length: 120 }, (_, i) => row(`guard-soundoffs/${i}.jpg`, 5))
    world({ orphans, claim: (names) => names.filter((n) => !n.endsWith('.thumb.jpg')) })   // no thumbnails exist in storage
    removeAll()
    const res = await run()
    const claims = callsTo('storage_retire_claim')
    expect(claims.map((c) => (c.p_names as string[]).length)).toEqual([100, 100, 40])
    for (const c of claims) {
      expect(c.p_bucket).toBe('photos')
      expect(c.p_purpose).toBe('orphan')
      expect(typeof c.p_run_id).toBe('string')
      const names = c.p_names as string[]
      for (const n of names.filter((x) => !x.endsWith('.thumb.jpg'))) expect(names).toContain(`${n}.thumb.jpg`)
    }
    expect(new Set(claims.map((c) => c.p_run_id)).size).toBe(1)
    // what reaches storage is exactly what the claim returned: originals only here
    const removed = h.remove.mock.calls.flatMap((c) => c[0] as string[])
    expect(removed).toHaveLength(120)
    expect(removed.every((n) => !n.endsWith('.thumb.jpg'))).toBe(true)
    expect(h.storageFrom.mock.calls.every((c) => c[0] === 'photos')).toBe(true)
    // finish after each remove, with the removed flags
    const finishes = callsTo('storage_retire_finish')
    expect(finishes.map((f) => (f.p_names as string[]).length)).toEqual([50, 50, 20])
    expect((finishes[0].p_removed as boolean[]).every(Boolean)).toBe(true)
    expect(res).toMatchObject({ candidates: 120, claimed: 120, skipped: 120, deleted: 120, bytes: 600 })
    expect(h.insert).toHaveBeenCalledWith({ folder: 'guard-soundoffs', deleted_count: 120, deleted_bytes: 600 })
  })

  it('a name the claim did not return (referenced, too young, a writer holds it) is never removed', async () => {
    world({ orphans: [row('a/1.jpg'), row('a/2.jpg')], claim: (names) => names.filter((n) => n === 'a/2.jpg') })
    removeAll()
    const res = await run()
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith(['a/2.jpg'])
    expect(res).toMatchObject({ candidates: 2, claimed: 1, deleted: 1, skipped: 3 })
  })

  it('a name the claim returns that was never asked for is ignored (defence in depth)', async () => {
    world({ orphans: [row('a/1.jpg')], claim: () => ['a/1.jpg', 'employees/secret.jpg'] })
    removeAll()
    await run()
    expect(h.remove.mock.calls.flatMap((c) => c[0] as string[])).toEqual(['a/1.jpg'])
  })

  it('order: sweep, pre-filter, claim, remove, finish, log, prune', async () => {
    world({ orphans: [row('a/1.jpg')] })
    removeAll()
    await run()
    expect(h.calls).toEqual([
      'rpc:storage_retire_stale_claims', 'rpc:storage_retire_stale_claims', 'rpc:storage_retire_stale_claims', 'rpc:get_orphan_storage_paths', 'rpc:storage_retire_claim', 'remove',
      'rpc:storage_retire_finish', 'rpc:get_orphan_movement_document_paths', 'rpc:get_orphan_video_paths', 'log', 'rpc:storage_retire_prune',
    ])
  })

  it('recovery sweep: a stale claim is removed and finished BEFORE the pre-filter runs; an already-missing object still finishes', async () => {
    // The settle (all-false finish, nothing absent in this scenario: 0) runs first; the real finish moves both names.
    world({ stale: ['a/crashed.jpg', 'a/gone.jpg'], finish: (_n, removed) => (removed.some(Boolean) ? 2 : 0) })
    h.remove.mockImplementation(async (p: string[]) => ({ data: p.filter((n) => n !== 'a/gone.jpg').map((name) => ({ name })), error: null }))
    const res = await run()
    expect(h.calls.slice(0, 7)).toEqual([
      'rpc:storage_retire_stale_claims', 'rpc:storage_retire_finish', 'remove', 'rpc:storage_retire_finish', 'rpc:storage_retire_stale_claims', 'rpc:storage_retire_stale_claims', 'rpc:get_orphan_storage_paths',
    ])
    expect(h.remove).toHaveBeenCalledWith(['a/crashed.jpg', 'a/gone.jpg'])
    expect(callsTo('storage_retire_finish')[0].p_removed).toEqual([false, false])   // the settle never claims a removal
    const fin = callsTo('storage_retire_finish')[1]
    expect(fin.p_names).toEqual(['a/crashed.jpg', 'a/gone.jpg'])
    expect(fin.p_removed).toEqual([true, false])   // the database finishes the missing one too (object already absent)
    expect(callsTo('storage_retire_stale_claims')[0]).toEqual({ p_purpose: 'orphan', p_bucket: 'photos', p_limit: 1000 })
    expect(res).toMatchObject({ recovered: 2, deleted: 2 })
  })

  it('F8: a failed removal keeps the claim (no finish for that batch), is degraded, and the other batches still run', async () => {
    world({ orphans: Array.from({ length: 300 }, (_, i) => row(`a/${i}.jpg`)), claim: (n) => n.filter((x) => !x.endsWith('.thumb.jpg')) })
    const ok = async (p: string[]) => ({ data: p.map((name) => ({ name })), error: null })
    h.remove.mockImplementationOnce(ok).mockImplementationOnce(ok).mockImplementationOnce(ok).mockImplementationOnce(ok)
      .mockImplementationOnce(async () => ({ data: null, error: { message: 'boom' } })).mockImplementation(ok)
    const res = await run()
    expect(h.remove).toHaveBeenCalledTimes(6)
    expect(callsTo('storage_retire_finish')).toHaveLength(5)   // the failing batch was never finished: its claim stays
    expect(res).toMatchObject({ deleted: 250, degraded: true })
    expect(res.failures).toEqual(['batch 5: boom'])
    expect(String(res.degraded_detail)).toContain('batch 5: boom')
  })

  it('a removal the storage API did not report stays claimed (finish gets removed=false; the database keeps the claim)', async () => {
    world({ orphans: [row('a/1.jpg'), row('a/2.jpg')], claim: (n) => n.filter((x) => !x.endsWith('.thumb.jpg')), finish: () => 1 })
    h.remove.mockResolvedValue({ data: [{ name: 'a/1.jpg' }], error: null })
    const res = await run()
    expect(callsTo('storage_retire_finish')[0].p_removed).toEqual([true, false])
    expect(res).toMatchObject({ deleted: 1, degraded: true })
  })

  it('strict failure-rate abort: once 20+ claimed names failed, no further batch is claimed and the run throws', async () => {
    world({ orphans: Array.from({ length: 300 }, (_, i) => row(`a/${i}.jpg`)), claim: (n) => n.filter((x) => !x.endsWith('.thumb.jpg')) })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    await expect(run()).rejects.toThrow(/aborted/)
    expect(h.remove).toHaveBeenCalledTimes(1)               // 50 claimed names failed at once -> stop
    expect(callsTo('storage_retire_claim')).toHaveLength(1)
    expect(callsTo('storage_retire_finish')).toHaveLength(0)
  })

  it('a minority of failed batches (<= 20% of attempts) does not stop the run: degraded, everything else still goes', async () => {
    world({ orphans: Array.from({ length: 500 }, (_, i) => row(`a/${i}.jpg`)), claim: (n) => n.filter((x) => !x.endsWith('.thumb.jpg')) })
    const ok = async (p: string[]) => ({ data: p.map((name) => ({ name })), error: null })
    // batches of 50 names: 4 good (200 attempts), then one failing batch = 50 of 250 = exactly 20%, which is not over the line
    h.remove.mockImplementationOnce(ok).mockImplementationOnce(ok).mockImplementationOnce(ok).mockImplementationOnce(ok)
      .mockImplementationOnce(async () => ({ data: null, error: { message: 'blip' } }))
      .mockImplementation(ok)
    const res = await run()
    expect(h.remove).toHaveBeenCalledTimes(10)
    expect(res).toMatchObject({ claimed: 500, deleted: 450, degraded: true })
  })

  it('rpc errors throw (the cron records failed): sweep, pre-filter and claim', async () => {
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'denied' } })
    await expect(run()).rejects.toThrow(/stale claims rpc: denied/)
    h.rpc.mockReset()
    h.rpc.mockResolvedValueOnce({ data: [], error: null }).mockResolvedValueOnce({ data: [], error: null }).mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'nope' } })
    await expect(run()).rejects.toThrow(/^rpc: nope/)
    world({ orphans: [row('a/1.jpg')], claimError: true })
    await expect(run()).rejects.toThrow(/claim rpc \(batch 1, \d+ ms\): claim denied/)
    expect(h.remove).not.toHaveBeenCalled()
  })

  it('a prune error is reported but never fatal', async () => {
    world({ orphans: [row('a/1.jpg')], pruneError: true })
    removeAll()
    const res = await run()
    expect(res).toMatchObject({ deleted: 2, degraded: true })
    expect(res.failures).toEqual(['prune: no prune'])
  })

  it('logs per folder what was actually removed, thumbnails counted by their folder', async () => {
    world({ orphans: [row('guard-soundoffs/1.jpg', 7), row('sa-soundoffs/2.jpg', 9)] })
    removeAll()
    await run()
    expect(h.insert).toHaveBeenCalledWith({ folder: 'guard-soundoffs', deleted_count: 2, deleted_bytes: 7 })   // original + its thumbnail
    expect(h.insert).toHaveBeenCalledWith({ folder: 'sa-soundoffs', deleted_count: 2, deleted_bytes: 9 })
  })
})

describe('cleanup-orphan-storage route: the switch and the dry run', () => {
  const work = (): World => ({
    stale: ['a/crashed.jpg'], staleMovement: ['ias/u/crashed.pdf'],
    orphans: [row('guard-soundoffs/1.jpg'), row('guard-soundoffs/2.jpg')], movementOrphans: [row('ias/u/3.pdf')],
  })
  const nothingRemoved = () => {
    expect(callsTo('storage_retire_claim')).toEqual([])
    expect(h.remove).not.toHaveBeenCalled()
    expect(h.insert).not.toHaveBeenCalled()
    expect(callsTo('storage_retire_prune')).toEqual([])
    expect(callsTo('storage_retire_finish').every((c) => (c.p_removed as boolean[]).every((x) => x === false))).toBe(true)
  }

  // Failure caught: the owner switches the clean-up off and the next night still removes files (a claim, or the recovery sweep's retry).
  for (const [label, data] of [['enabled false', { enabled: false }], ['enabled null', { enabled: null }], ['enabled the string "true"', { enabled: 'true' }]] as const) {
    it(`${label}: a healthy skip that reads what it would remove, with no claim and no removal (recovery sweep included)`, async () => {
      world(work())
      h.reg.data = data
      const res = await run()
      nothingRemoved()
      expect(res).toEqual({
        skipped: true, dry_run: true, reason: 'switch_off', recovered: 0, stale_pending: 2, access_log_pruned: 0,
        candidates_sample: { 'guard-soundoffs': 2, 'movement-documents/ias': 1 },
      })
    })
  }

  // Failure caught: a migration that never added the row leaves the clean-up off for good while Cron Health stays green.
  it('a missing row: the same dry run, reported degraded', async () => {
    world(work())
    h.reg.data = null
    const res = await run()
    nothingRemoved()
    expect(res).toMatchObject({ skipped: true, dry_run: true, reason: 'switch_missing', degraded: true })
    expect(String(res.degraded_detail)).toContain('switch row is missing')
  })

  // Failure caught: a failed read of the switch is taken as "on" and files are removed.
  it('a failed read fails the run before anything is read, pruned or removed', async () => {
    world(work())
    h.reg.error = { message: 'boom' }
    await expect(run()).rejects.toThrow('switch could not be read')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.remove).not.toHaveBeenCalled()
    expect(h.prune.cutoffs).toEqual([])
  })

  // Failure caught: the access log grows for ever (never pruned while the switch is off), or recent rows are pruned.
  it.each([true, false])('prunes access log rows older than 180 days (switch enabled: %s)', async (enabled) => {
    world()
    h.reg.data = { enabled }
    h.prune.count = 3
    const res = await withClock(run)
    expect(h.from).toHaveBeenCalledWith('media_access_log')
    expect(h.prune.cutoffs).toEqual([['at', new Date(1_000_000 - 180 * 86_400_000).toISOString()]])
    expect(res.access_log_pruned).toBe(3)
  })

  // Failure caught: a prune problem fails the whole night's clean-up, is swallowed, or a database without the table reads as degraded.
  it('a failed prune is reported, never fatal; a missing table is silent', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    world({ orphans: [row('a/1.jpg')] })
    removeAll()
    h.prune.error = { code: '57014', message: 'timeout' }
    const res = await run()
    expect(res).toMatchObject({ deleted: 2, degraded: true, failures: ['access log prune failed'] })
    h.prune.error = { code: 'PGRST205', message: 'no table' }
    const quiet = await run()
    expect(quiet).toMatchObject({ failures: [] })
    expect(quiet.degraded).toBeUndefined()
    err.mockRestore()
  })
})

describe('cleanup-orphan-storage route: the movement-documents pass', () => {
  const mrow = (name: string, size = 10) => ({ name, size_bytes: size, created_at: '2026-09-01T00:00:00Z', folder: name.split('/')[0] })
  const idx = (fn: string, bucket?: string) => h.rpc.mock.calls.findIndex((c) => c[0] === fn && (bucket === undefined || (c[1] as Args).p_bucket === bucket))

  it('the pre-filter ALWAYS precedes the claim, and nothing is claimed for a quiet bucket', async () => {
    world({ orphans: [row('a/1.jpg')], movementOrphans: [] })
    removeAll()
    await run()
    expect(callsTo('get_orphan_movement_document_paths')).toEqual([{ limit_n: 5000 }])
    expect(callsTo('storage_retire_claim').filter((c) => c.p_bucket === 'movement-documents')).toEqual([])
    expect(h.removals.filter((r) => r.bucket === 'movement-documents')).toEqual([])
    world({ movementOrphans: [mrow('guard-movements/slot/u1/1-a.pdf', 30)] })
    h.calls.length = 0
    removeAll()
    await run()
    const order = h.calls.filter((c) => c === 'rpc:get_orphan_movement_document_paths' || c === 'rpc:storage_retire_claim')
    expect(order).toEqual(['rpc:get_orphan_movement_document_paths', 'rpc:storage_retire_claim'])
  })

  it('claims p_bucket movement-documents with the SAME run id, no thumbnail names, and removes only what the claim returned from THAT bucket', async () => {
    const names = ['guard-movements/s/u/1-a.pdf', 'guard-movements/s/u/2-b.jpg', 'ias/u/3-c.pdf']
    world({
      orphans: [row('a/1.jpg')],
      movementOrphans: names.map((n) => mrow(n, 7)),
      claim: (n) => n.filter((x) => x !== 'guard-movements/s/u/2-b.jpg' && !x.endsWith('.thumb.jpg')),   // 2-b is held by a writer / referenced: not returned
    })
    removeAll()
    const res = await run()
    const mclaims = callsTo('storage_retire_claim').filter((c) => c.p_bucket === 'movement-documents')
    expect(mclaims).toHaveLength(1)
    expect(mclaims[0].p_names).toEqual(names)                                  // exactly the pre-filter's list, never a thumbnail twin
    expect(mclaims[0].p_purpose).toBe('orphan')
    expect(new Set(callsTo('storage_retire_claim').map((c) => c.p_run_id)).size).toBe(1)
    expect(h.removals.find((r) => r.bucket === 'movement-documents')).toEqual({ bucket: 'movement-documents', names: ['guard-movements/s/u/1-a.pdf', 'ias/u/3-c.pdf'] })
    expect(h.removals.find((r) => r.bucket === 'photos')?.names).not.toContain('guard-movements/s/u/1-a.pdf')
    const fin = callsTo('storage_retire_finish').find((f) => f.p_bucket === 'movement-documents')
    expect(fin).toMatchObject({ p_names: ['guard-movements/s/u/1-a.pdf', 'ias/u/3-c.pdf'], p_removed: [true, true] })
    expect(res.by_bucket).toMatchObject({ 'movement-documents': { candidates: 3, claimed: 2, skipped: 1, deleted: 2 } })
    expect(res).toMatchObject({ candidates: 4, deleted: 3 })
    // logged under the bucket-prefixed folder so photos rows stay as they were
    expect(h.insert).toHaveBeenCalledWith({ folder: 'movement-documents/guard-movements', deleted_count: 1, deleted_bytes: 7 })
    expect(h.insert).toHaveBeenCalledWith({ folder: 'movement-documents/ias', deleted_count: 1, deleted_bytes: 7 })
  })

  it('a name the movement claim returns that the pre-filter never listed is ignored', async () => {
    world({ movementOrphans: [mrow('guard-movements/s/u/1-a.pdf')], claim: () => ['guard-movements/s/u/1-a.pdf', 'guard-movements/s/u/other.pdf'] })
    removeAll()
    await run()
    expect(h.removals).toEqual([{ bucket: 'movement-documents', names: ['guard-movements/s/u/1-a.pdf'] }])
  })

  it('recovery sweeps EVERY bucket before any new claim; a stale movement claim is removed from the movement bucket and finished', async () => {
    world({ staleMovement: ['guard-movements/s/u/crashed.pdf'], movementOrphans: [mrow('ias/u/new.pdf')] })
    removeAll()
    const res = await run()
    expect(callsTo('storage_retire_stale_claims')).toEqual([
      { p_purpose: 'orphan', p_bucket: 'photos', p_limit: 1000 },
      { p_purpose: 'orphan', p_bucket: 'movement-documents', p_limit: 1000 },
      { p_purpose: 'orphan', p_bucket: 'videos', p_limit: 1000 },
    ])
    expect(h.removals[0]).toEqual({ bucket: 'movement-documents', names: ['guard-movements/s/u/crashed.pdf'] })
    expect(idx('storage_retire_stale_claims', 'movement-documents')).toBeLessThan(idx('get_orphan_storage_paths'))
    expect(idx('storage_retire_finish', 'movement-documents')).toBeLessThan(idx('get_orphan_movement_document_paths'))
    expect((res.by_bucket as Record<string, { recovered: number }>)['movement-documents'].recovered).toBe(1)
    expect(res.recovered).toBe(1)
  })

  it('the failure-rate abort is shared: a failing photos pass stops the run before the movement pass claims anything', async () => {
    world({ orphans: Array.from({ length: 300 }, (_, i) => row(`a/${i}.jpg`)), movementOrphans: [mrow('ias/u/1.pdf')], claim: (n) => n.filter((x) => !x.endsWith('.thumb.jpg')) })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    await expect(run()).rejects.toThrow(/aborted/)
    expect(callsTo('storage_retire_claim').every((c) => c.p_bucket === 'photos')).toBe(true)
    expect(callsTo('get_orphan_movement_document_paths')).toEqual([])
  })

  it('a failing movement removal keeps its claim (no finish), is degraded, and counts toward the shared rate', async () => {
    world({ movementOrphans: Array.from({ length: 30 }, (_, i) => mrow(`guard-movements/s/u/${i}.pdf`)) })
    h.remove.mockResolvedValue({ data: null, error: { message: 'boom' } })
    await expect(run()).rejects.toThrow(/aborted/)   // 30 of 30 failed >= 20 attempts, > 20%
    expect(callsTo('storage_retire_finish')).toEqual([])
  })

  it('a movement rpc error throws, but what the photos pass already removed is still logged and the prune is skipped', async () => {
    world({ orphans: [row('guard-soundoffs/1.jpg', 4)] })
    removeAll()
    const base = h.rpc.getMockImplementation()!
    h.rpc.mockImplementation(async (fn: string, args: Args) => (fn === 'get_orphan_movement_document_paths' ? { data: null, error: { message: 'mv denied' } } : base(fn, args)))
    await expect(run()).rejects.toThrow(/^movement-documents rpc: mv denied/)
    expect(h.insert).toHaveBeenCalledWith({ folder: 'guard-soundoffs', deleted_count: 2, deleted_bytes: 4 })
    expect(callsTo('storage_retire_prune')).toEqual([])
  })

  it('a movement claim error throws before anything is removed from that bucket', async () => {
    world({ movementOrphans: [mrow('ias/u/1.pdf')], claimError: true })
    await expect(run()).rejects.toThrow(/movement-documents claim rpc \(batch 1, \d+ ms\): claim denied/)
    expect(h.removals.filter((r) => r.bucket === 'movement-documents')).toEqual([])
  })
})

describe('cleanup-orphan-storage route: the videos pass', () => {
  // Failure caught: old videos are never cleaned up, or are claimed with thumbnail names / removed from the wrong bucket.
  it('claims the listed videos without thumbnail names and removes them from the videos bucket', async () => {
    world({ videoOrphans: [row('incidents/video/u/v.mp4', 30)] })
    removeAll()
    const res = await run()
    expect(callsTo('storage_retire_claim')).toEqual([expect.objectContaining({ p_bucket: 'videos', p_names: ['incidents/video/u/v.mp4'] })])
    expect(h.removals).toEqual([{ bucket: 'videos', names: ['incidents/video/u/v.mp4'] }])
    expect(res).toMatchObject({ deleted: 1, by_bucket: { videos: { candidates: 1, deleted: 1 } } })
    expect(h.insert).toHaveBeenCalledWith({ folder: 'videos/incidents', deleted_count: 1, deleted_bytes: 30 })
  })

  // Failure caught: before the database has the video pre-filter, the nightly dry run fails instead of reporting.
  it('dry run without the video pre-filter: still the degraded dry run', async () => {
    world({ orphans: [row('a/1.jpg')], videoPrefilterMissing: true })
    h.reg.data = null
    expect(await run()).toMatchObject({ skipped: true, dry_run: true, degraded: true, candidates_sample: { a: 1 } })
    expect(h.remove).not.toHaveBeenCalled()
  })

  // Failure caught: a real run claims or removes videos although their pre-filter could not be read.
  it('real run without the video pre-filter: no video is claimed or removed', async () => {
    world({ videoPrefilterMissing: true })
    await expect(run()).rejects.toThrow(/^videos rpc: no function/)
    expect(callsTo('storage_retire_claim')).toEqual([])
    expect(h.remove).not.toHaveBeenCalled()
  })
})

describe('cleanup-orphan-storage route: claim duration (#1856)', () => {
  it('a claim that took 2,500 ms is reported as max_claim_ms and degrades the run with the figure', async () => {
    world({ orphans: [row('a/1.jpg')], claimMs: 2500 })
    removeAll()
    const res = await withClock(run)
    expect(res).toMatchObject({ max_claim_ms: 2500, degraded: true })
    expect(String(res.degraded_detail)).toContain('slowest claim batch took 2500 ms (limit 5000 ms)')
  })

  it('a claim that took 1,900 ms is reported but does not degrade the run', async () => {
    world({ orphans: [row('a/1.jpg')], claimMs: 1900 })
    removeAll()
    const res = await withClock(run)
    expect(res.max_claim_ms).toBe(1900)
    expect(res.degraded).toBeUndefined()
  })

  it('a run that claimed nothing reports max_claim_ms 0', async () => {
    world()
    expect((await run()).max_claim_ms).toBe(0)
  })

  it('a claim rpc that ERRORS after 5,100 ms fails the run and the error names the batch and the duration', async () => {
    world({ orphans: [row('a/1.jpg')], claimError: true, claimMs: 5100 })
    await expect(withClock(run)).rejects.toThrow(/claim rpc \(batch 1, 5100 ms\): claim denied/)
    expect(h.remove).not.toHaveBeenCalled()
  })
})

describe('cleanup-orphan-storage: settle absent stale claims first (#2253)', () => {
  it('the all-false finish runs BEFORE any storage.remove; the gone-object claim counts as recovered, the live one fails and keeps its claim', async () => {
    world({
      stale: ['a/gone.jpg', 'a/live.jpg'],
      staleAfter: ['a/live.jpg'],                                          // the settle moved the gone one
      finish: (_n, removed) => (removed.some(Boolean) ? 0 : 1),
    })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    const res = await run()
    expect(h.calls.slice(0, 4)).toEqual(['rpc:storage_retire_stale_claims', 'rpc:storage_retire_finish', 'rpc:storage_retire_stale_claims', 'remove'])
    expect(callsTo('storage_retire_finish')).toEqual([{ p_bucket: 'photos', p_names: ['a/gone.jpg', 'a/live.jpg'], p_removed: [false, false] }])
    expect(h.removals[0]).toEqual({ bucket: 'photos', names: ['a/live.jpg'] })   // never the settled name
    expect(res).toMatchObject({ recovered: 1, deleted: 0, degraded: true })
    expect(res.failures).toEqual(['recovery 1: storage down'])
  })

  it('a settle error is fatal like any rpc error: the run fails and nothing is removed', async () => {
    world({ stale: ['a/gone.jpg'] })
    const base = h.rpc.getMockImplementation()!
    h.rpc.mockImplementation(async (fn: string, args: Args) => (fn === 'storage_retire_finish' ? { data: null, error: { message: 'finish denied' } } : base(fn, args)))
    await expect(run()).rejects.toThrow(/finish denied/)
    expect(h.remove).not.toHaveBeenCalled()
  })

  it('accounting: 100 settled gone-object claims are NOT removal attempts, so 20 failing live removals are 20 of 20 and abort the run', async () => {
    const gone = Array.from({ length: 100 }, (_, i) => `a/gone${i}.jpg`)
    const live = Array.from({ length: 20 }, (_, i) => `a/live${i}.jpg`)
    world({ stale: [...gone, ...live], staleAfter: live, finish: (_n, removed) => (removed.some(Boolean) ? 0 : removed.length === 100 ? 100 : 0) })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    const sb = {
      rpc: (fn: string, args: unknown) => h.rpc(fn, args),
      storage: { from: () => ({ remove: (p: string[]) => h.remove(p) }) },
      from: () => ({ insert: (row: unknown) => h.insert(row) }),
    }
    const res = await runOrphanRetirement(sb)
    expect(res).toMatchObject({ aborted: true, recovered: 100, deleted: 0 })
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith(live)
    expect(callsTo('storage_retire_claim')).toEqual([])
  })
  // R1-B1: the stale rpc pages (absent objects first, STALE_SWEEP_LIMIT rows), so a list above the limit needs every page settled
  // before the first removal. A stateful ledger: an all-false finish settles only the gone names; the rpc returns the first page.
  const pagedLedger = (goneCount: number, liveCount: number, opts: { neverDrains?: boolean } = {}) => {
    const gone = new Set(Array.from({ length: goneCount }, (_, i) => `a/gone${i}.jpg`))
    const live = Array.from({ length: liveCount }, (_, i) => `a/live${i}.jpg`)
    world({})
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    h.rpc.mockImplementation(async (fn: string, args: Args) => {
      if (fn === 'storage_retire_stale_claims') {
        if (args.p_bucket !== 'photos') return { data: [], error: null }
        const page = opts.neverDrains ? [...gone] : [...gone, ...live].slice(0, 1000)
        return { data: page.slice(0, 1000).map((name) => ({ bucket_id: 'photos', name })), error: null }
      }
      if (fn === 'storage_retire_finish' && (args.p_removed as boolean[]).every((v) => !v)) {
        let n = 0
        if (opts.neverDrains) return { data: (args.p_names as string[]).length, error: null }
        for (const name of args.p_names as string[]) if (gone.delete(name)) n++
        return { data: n, error: null }
      }
      return base(fn, args)
    })
    return { gone, live }
  }
  const bareSb = () => ({
    rpc: (fn: string, args: unknown) => h.rpc(fn, args),
    storage: { from: () => ({ remove: (p: string[]) => h.remove(p) }) },
    from: () => ({ insert: (row: unknown) => h.insert(row) }),
  })

  it('R1-B1: above STALE_SWEEP_LIMIT every page of gone-object claims is settled BEFORE any removal: 1,100 gone + 20 failing live is 20 of 20 and aborts', async () => {
    const { gone, live } = pagedLedger(1100, 20)
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    const res = await runOrphanRetirement(bareSb())
    expect(res).toMatchObject({ aborted: true, recovered: 1100, deleted: 0 })
    expect(gone.size).toBe(0)
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith(live)   // only the live names ever reach Storage
    const lastFinish = Math.max(...h.rpc.mock.calls.map((c, i) => (c[0] === 'storage_retire_finish' ? h.rpc.mock.invocationCallOrder[i] : 0)))
    expect(h.remove.mock.invocationCallOrder[0]).toBeGreaterThan(lastFinish)   // every settle finish precedes the first removal
    expect(callsTo('storage_retire_finish').every((c) => (c.p_removed as boolean[]).every((v) => !v))).toBe(true)
    expect(callsTo('storage_retire_claim')).toEqual([])
  })

  it('R1-B1: the pass cap stops a stale list that never drains (settle passes are bounded, the rest waits for the next run)', async () => {
    pagedLedger(1500, 0, { neverDrains: true })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    await runOrphanRetirement(bareSb(), { passes: [{ bucket: 'photos', prefilterRpc: 'get_orphan_storage_paths', thumbs: true }] })
    // MAX passes settle 1,000 names each (10 finish calls per pass), plus one final read; never an endless loop
    expect(callsTo('storage_retire_stale_claims')).toHaveLength(STALE_SETTLE_MAX_PASSES + 1)
    expect(callsTo('storage_retire_finish').length).toBeGreaterThanOrEqual(STALE_SETTLE_MAX_PASSES * 10)
  })

})
