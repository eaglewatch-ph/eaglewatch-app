import { describe, it, expect, vi, beforeEach } from 'vitest'
// Selfie retention deletes photo files for good and stays OFF until the owner flips its registry row, so the tests pin (1) the STRICT kill
// switch (anything but an existing row with enabled === true deletes nothing; off runs only the deletion-free repair + mark), (2) the ORDER of the protocol (recovery sweep -> mark ->
// candidates -> claim -> remove -> finish -> mark -> log) and that only names the claim call RETURNED reach storage.remove, (3) the abort.
const h = vi.hoisted(() => ({
  rpc: vi.fn(), remove: vi.fn(), insert: vi.fn(), calls: [] as string[], removals: [] as string[][],
  reg: { data: null as unknown, error: null as unknown }, cap: { data: null as unknown },
}))
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) =>
    handler({
      rpc: (fn: string, args: unknown) => { h.calls.push(`rpc:${fn}`); return h.rpc(fn, args) },
      storage: { from: () => ({ remove: (p: string[]) => { h.calls.push('remove'); h.removals.push(p); return h.remove(p) } }) },
      from: (table: string) => {
        h.calls.push(`from:${table}`)
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => (table === 'notification_registry' ? h.reg : h.cap),
          insert: (row: unknown) => { h.calls.push('log'); return h.insert(row) },
        }
        return chain
      },
    }, req),
}))
import { GET } from '../route'
import { STALE_SETTLE_MAX_PASSES } from '@/lib/storage/retire-orphans'
import { parseBatchCap, retentionLogFolder, runSelfieRetention, DEFAULT_BATCH_CAP, MAX_BATCH_CAP } from '@/lib/storage/retire-selfies'
import { readStorageSwitch } from '@/lib/storage/storage-switch'

type Args = Record<string, unknown>
const run = () => GET(new Request('http://x/api/cron/selfie-retention')) as unknown as Promise<Record<string, unknown>>
const row = (name: string, size = 10) => ({ name, size_bytes: size, folder: name.split('/')[0] })
const names = (n: number, folder = 'guard-soundoffs') => Array.from({ length: n }, (_, i) => row(`${folder}/u/${i}.jpg`))

interface World {
  stale?: string[]
  /** What the SECOND read of the stale list returns (after the settle moved something); default: the same list. */
  staleAfter?: string[]
  /** Milliseconds the (mocked) clock advances while a claim rpc runs. */
  claimMs?: number
  candidates?: ReturnType<typeof row>[]
  claim?: (names: string[]) => string[]
  claimError?: boolean
  finish?: (names: string[], removed: boolean[]) => number
  mark?: (runId: unknown) => unknown
}
// The route passes no `now`, so the runner reads Date.now: tests that time a claim advance this clock from inside the rpc mock.
const clock = { t: 1_000_000 }
const withClock = async <T,>(fn: () => Promise<T>): Promise<T> => {
  clock.t = 1_000_000
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.t)
  try { return await fn() } finally { spy.mockRestore() }
}
const world = (w: World = {}) => {
  let staleReads = 0
  h.rpc.mockImplementation(async (fn: string, args: Args) => {
    switch (fn) {
      case 'storage_retire_stale_claims': {
        const list = ++staleReads > 1 && w.staleAfter ? w.staleAfter : w.stale
        return { data: (list ?? []).map((name) => ({ bucket_id: 'photos', name })), error: null }
      }
      case 'selfie_retention_mark': return { data: (w.mark ?? (() => ({ retirements: 1, soundoffs: 2 })))(args.p_run_id), error: null }
      case 'selfie_retention_candidates': return { data: w.candidates ?? [], error: null }
      case 'storage_retire_claim':
        clock.t += w.claimMs ?? 0
        if (w.claimError) return { data: null, error: { message: 'claim denied' } }
        return { data: (w.claim ?? ((n: string[]) => n))(args.p_names as string[]), error: null }
      case 'storage_retire_finish': {
        const removed = args.p_removed as boolean[]
        return { data: (w.finish ?? (() => removed.filter(Boolean).length))(args.p_names as string[], removed), error: null }
      }
      default: throw new Error(`unexpected rpc ${fn}`)
    }
  })
}
const removeAll = () => h.remove.mockImplementation(async (p: string[]) => ({ data: p.map((name) => ({ name })), error: null }))
const callsTo = (fn: string) => h.rpc.mock.calls.filter((c) => c[0] === fn).map((c) => c[1] as Args)
const enable = () => { h.reg.data = { enabled: true }; h.reg.error = null }

beforeEach(() => {
  vi.clearAllMocks()
  h.calls.length = 0
  h.removals.length = 0
  h.reg.data = null
  h.reg.error = null
  h.cap.data = null
  h.insert.mockResolvedValue({ error: null })
  removeAll()
})

describe('kill switch (strict: only an existing row with enabled === true removes anything)', () => {
  for (const [label, data] of [
    ['a missing row', null],
    ['enabled null', { enabled: null }],
    ['enabled false', { enabled: false }],
    ['enabled the string "true"', { enabled: 'true' }],
    ['enabled 1', { enabled: 1 }],
    ['a row without the column', {}],
  ] as const) {
    it(`${label} -> no deletion: only the deletion-free repair (stale_claims + all-false finish) and the idempotent mark, no claim, no removal, no log, a healthy skip`, async () => {
      world({ candidates: names(3) })
      h.reg.data = data
      const out = await run()
      expect(out).toEqual({ skipped: true, reason: 'registry_disabled', recovered: 0, stale_pending: 0, marked: 2 })
      expect(h.rpc.mock.calls.map((c) => c[0])).toEqual(['storage_retire_stale_claims', 'selfie_retention_mark'])
      expect(callsTo('selfie_retention_mark')).toEqual([{ p_run_id: null }])
      expect(h.remove).not.toHaveBeenCalled()
      expect(h.insert).not.toHaveBeenCalled()
      expect(h.calls).toEqual(['from:notification_registry', 'rpc:storage_retire_stale_claims', 'rpc:selfie_retention_mark'])
    })
  }
  it('switched off: a failing label step fails the run (visible) and still deletes nothing', async () => {
    world({})
    h.rpc.mockImplementation(async (fn: string) =>
      fn === 'selfie_retention_mark' ? { data: null, error: { message: 'mark denied' } } : { data: [], error: null })
    h.reg.data = { enabled: false }
    await expect(run()).rejects.toThrow('label step failed: mark denied')
    expect(h.remove).not.toHaveBeenCalled()
    expect(h.rpc.mock.calls.map((c) => c[0])).toEqual(['storage_retire_stale_claims', 'selfie_retention_mark'])
  })
  it('a failed read of the switch fails the run (never a silent skip) and still does no work', async () => {
    world({ candidates: names(3) })
    h.reg.error = { message: 'boom' }
    await expect(run()).rejects.toThrow('switch could not be read')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.remove).not.toHaveBeenCalled()
  })
  // Failure caught: the shared switch reader reports 'on' for a truthy value, or turns a read error into an answer, so a clean-up deletes
  // while its owner believes it is off.
  it('readStorageSwitch: on only for enabled === true, off for any other row, missing for no row, throws on a read error', async () => {
    const reply = (data: unknown, error: unknown = null) => {
      const chain: Record<string, unknown> = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data, error }) }
      return { from: () => chain }
    }
    expect(await readStorageSwitch(reply({ enabled: true }), 'k')).toBe('on')
    for (const v of [{}, { enabled: false }, { enabled: null }, { enabled: 'true' }, { enabled: 1 }]) {
      expect(await readStorageSwitch(reply(v), 'k')).toBe('off')
    }
    expect(await readStorageSwitch(reply(null), 'k')).toBe('missing')
    await expect(readStorageSwitch(reply(null, { message: 'boom' }), 'k')).rejects.toThrow('could not be read')
  })
})

describe('switched off: the deletion-free repair of claims a failed ON run left', () => {
  const off = () => { h.reg.data = { enabled: false }; h.reg.error = null }
  const stale = (n: number) => Array.from({ length: n }, (_, i) => `guard-soundoffs/u/s${i}.jpg`)

  it('stale_claims (same args as the ON sweep) -> finish with every p_removed false -> mark(null), in that order, and reports the repaired count', async () => {
    off()
    world({ stale: stale(3), staleAfter: stale(1), finish: () => 2 })   // the settle moved 2; one remains
    const out = await run()
    expect(h.rpc.mock.calls.map((c) => c[0])).toEqual(['storage_retire_stale_claims', 'storage_retire_finish', 'storage_retire_stale_claims', 'selfie_retention_mark'])
    // the second read is the settle's re-read after it moved something
    expect(callsTo('storage_retire_stale_claims')).toEqual(Array(2).fill({ p_purpose: 'retention', p_bucket: 'photos', p_limit: 1000 }))
    expect(callsTo('storage_retire_finish')).toEqual([{ p_bucket: 'photos', p_names: stale(3), p_removed: [false, false, false] }])
    expect(callsTo('selfie_retention_mark')).toEqual([{ p_run_id: null }])
    expect(out).toMatchObject({ skipped: true, reason: 'registry_disabled', recovered: 2, stale_pending: 1, marked: 2 })
  })
  it('never calls storage.remove, storage_retire_claim, the candidates read, or writes the cleanup log', async () => {
    off()
    world({ stale: stale(3), candidates: names(3) })
    await run()
    expect(h.remove).not.toHaveBeenCalled()
    expect(h.insert).not.toHaveBeenCalled()
    expect(callsTo('storage_retire_claim')).toEqual([])
    expect(callsTo('selfie_retention_candidates')).toEqual([])
  })
  it('zero stale claims -> no finish call, the mark still runs', async () => {
    off()
    world({ stale: [] })
    const out = await run()
    expect(h.rpc.mock.calls.map((c) => c[0])).toEqual(['storage_retire_stale_claims', 'selfie_retention_mark'])
    expect(out.recovered).toBe(0)
  })
  it('more than CLAIM_BATCH names are finished in batches of 100, all false', async () => {
    off()
    world({ stale: stale(250), staleAfter: [], finish: (n) => n.length })
    const out = await run()
    const fin = callsTo('storage_retire_finish')
    expect(fin.map((c) => (c.p_names as string[]).length)).toEqual([100, 100, 50])
    for (const c of fin) {
      expect((c.p_removed as boolean[]).length).toBe((c.p_names as string[]).length)
      expect((c.p_removed as boolean[]).every((v) => v === false)).toBe(true)
    }
    expect(fin.flatMap((c) => c.p_names as string[])).toEqual(stale(250))
    expect(out.recovered).toBe(250)
  })
  it('a stale_claims error fails the run, removes nothing and never reaches the mark', async () => {
    off()
    world({})
    h.rpc.mockImplementation(async (fn: string) =>
      fn === 'storage_retire_stale_claims' ? { data: null, error: { message: 'stale denied' } } : { data: [], error: null })
    await expect(run()).rejects.toThrow('stale denied')
    expect(h.remove).not.toHaveBeenCalled()
    expect(h.rpc.mock.calls.map((c) => c[0])).toEqual(['storage_retire_stale_claims'])
  })
  it('a finish error fails the run, removes nothing and never reaches the mark', async () => {
    off()
    world({ stale: stale(2) })
    h.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'storage_retire_stale_claims') return { data: stale(2).map((name) => ({ bucket_id: 'photos', name })), error: null }
      return { data: null, error: { message: 'finish denied' } }
    })
    await expect(run()).rejects.toThrow('finish denied')
    expect(h.remove).not.toHaveBeenCalled()
    expect(h.rpc.mock.calls.map((c) => c[0])).toEqual(['storage_retire_stale_claims', 'storage_retire_finish'])
  })
})

describe('enabled: protocol order', () => {
  it('recovery sweep -> mark -> candidates -> claim -> remove -> finish -> mark(run) -> log, only claimed names removed, thumbnails travel with originals', async () => {
    enable()
    h.cap.data = { value: '300' }
    world({
      stale: ['guard-soundoffs/u/old.jpg'],
      candidates: [row('guard-soundoffs/u/a.jpg', 100), row('sa-soundoffs/u/b.jpg', 50)],
      // the claim refuses sa-soundoffs/u/b.jpg (a writer holds it / a newer reference) and everything else it was not asked about
      claim: (n) => n.filter((x) => !x.startsWith('sa-soundoffs/u/b.jpg')).concat(['guard-soundoffs/u/NOT-ASKED.jpg']),
    })
    const out = await run()
    expect(h.calls.filter((c) => c !== 'log' && !c.startsWith('from:app_settings') && c !== 'from:storage_cleanup_log')).toEqual([
      'from:notification_registry',
      'rpc:storage_retire_stale_claims', 'rpc:storage_retire_finish',            // settle: the all-false finish moves only absent objects
      'remove', 'rpc:storage_retire_finish',                                       // recovery: remove the stale claim, finish it
      'rpc:selfie_retention_mark',                                                 // mark whatever an earlier run removed
      'rpc:selfie_retention_candidates',
      'rpc:storage_retire_claim', 'remove', 'rpc:storage_retire_finish',
      'rpc:selfie_retention_mark',                                                 // this run's removals
    ])
    expect(h.calls.at(-1)).toBe('log')
    expect(callsTo('storage_retire_stale_claims')[0]).toMatchObject({ p_purpose: 'retention', p_bucket: 'photos' })
    expect(callsTo('selfie_retention_candidates')[0]).toEqual({ p_limit: 300, p_years: 3 })
    const claim = callsTo('storage_retire_claim')
    expect(claim).toHaveLength(1)
    expect(claim[0]).toMatchObject({ p_bucket: 'photos', p_purpose: 'retention' })
    expect(claim[0].p_names).toEqual([
      'guard-soundoffs/u/a.jpg', 'guard-soundoffs/u/a.jpg.thumb.jpg', 'sa-soundoffs/u/b.jpg', 'sa-soundoffs/u/b.jpg.thumb.jpg',
    ])
    // storage.remove saw the recovery name, then exactly what the claim returned that was asked for - never the extra name
    expect(h.removals).toEqual([
      ['guard-soundoffs/u/old.jpg'],
      ['guard-soundoffs/u/a.jpg', 'guard-soundoffs/u/a.jpg.thumb.jpg'],
    ])
    const marks = callsTo('selfie_retention_mark')
    expect(marks[0].p_run_id).toBeNull()
    expect(marks[1].p_run_id).toBe(claim[0].p_run_id)
    expect(out).toMatchObject({ cap: 300, candidates: 2, claimed: 2, skipped: 2, deleted: 3, recovered: 1, marked: 4 })
    expect(out.degraded).toBeUndefined()
  })

  it('logs per top folder under selfie-retention/ (never a bare folder, never a zero-row entry)', async () => {
    enable()
    world({ candidates: [row('guard-soundoffs/u/a.jpg', 100), row('soundoffs/b.jpg', 40)] })
    await run()
    const rows = h.insert.mock.calls.map((c) => c[0] as { folder: string; deleted_count: number; deleted_bytes: number })
    expect(rows.map((r) => r.folder).sort()).toEqual(['selfie-retention/guard-soundoffs', 'selfie-retention/soundoffs'])
    expect(rows.find((r) => r.folder === 'selfie-retention/guard-soundoffs')).toMatchObject({ deleted_count: 2, deleted_bytes: 100 })
    expect(retentionLogFolder('photos', 'deployment-soundoffs/u/x.jpg')).toBe('selfie-retention/deployment-soundoffs')
  })

  it('a run with nothing to do removes nothing, logs nothing, does not mark with a run id', async () => {
    enable()
    world({ candidates: [] })
    const out = await run()
    expect(h.remove).not.toHaveBeenCalled()
    expect(h.insert).not.toHaveBeenCalled()
    expect(callsTo('storage_retire_claim')).toHaveLength(0)
    expect(callsTo('selfie_retention_mark')).toHaveLength(1)
    expect(out).toMatchObject({ candidates: 0, claimed: 0, deleted: 0 })
  })

  it('claims in batches of at most 100 names, thumbnails never split from their originals', async () => {
    enable()
    world({ candidates: names(120) })
    await run()
    const claim = callsTo('storage_retire_claim')
    expect(claim.map((c) => (c.p_names as string[]).length)).toEqual([100, 100, 40])
    for (const c of claim) for (const n of (c.p_names as string[]).filter((x) => !x.endsWith('.thumb.jpg'))) expect(c.p_names).toContain(`${n}.thumb.jpg`)
  })

  it('a removal that fails keeps the claim: finish is never called for it and the run reports it', async () => {
    enable()
    world({ candidates: [row('guard-soundoffs/u/a.jpg')] })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    const out = await run()
    expect(callsTo('storage_retire_finish')).toHaveLength(0)
    expect(out.deleted).toBe(0)
    expect(out.degraded).toBe(true)
    expect(String(out.degraded_detail)).toContain('storage down')
  })

  it('a claim rpc that fails on batch 2 still stamps what was removed (mark with a null run id, which also covers recovery removals) and the original error propagates', async () => {
    enable()
    world({ candidates: names(120) })   // 240 names with thumbnails -> batches 1 of 100, 2 of 100, 3 of 40
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    let claims = 0
    h.rpc.mockImplementation(async (fn: string, args: Args) =>
      fn === 'storage_retire_claim' && ++claims === 2 ? { data: null, error: { message: 'claim denied' } } : base(fn, args))
    await expect(run()).rejects.toThrow(/claim rpc \(batch 2, \d+ ms\): claim denied/)
    const marks = callsTo('selfie_retention_mark')
    expect(marks.map((m) => m.p_run_id)).toEqual([null, null])   // recovery mark, then the crash-path stamp (not scoped to this run's id)
    expect(h.removals).toHaveLength(1)                           // batch 1 only
    expect(h.insert).toHaveBeenCalled()                          // the per-folder log still ran
  })

  it('a recovery sweep that removed stale claims, then a failing rpc: the crash-path stamp is a null-run-id mark (it must reach the earlier run\'s rows)', async () => {
    enable()
    world({ stale: ['guard-soundoffs/u/s1.jpg', 'guard-soundoffs/u/s2.jpg'], candidates: names(2) })
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    h.rpc.mockImplementation(async (fn: string, args: Args) =>
      fn === 'selfie_retention_candidates' ? { data: null, error: { message: 'candidates denied' } } : base(fn, args))
    await expect(run()).rejects.toThrow('candidates rpc: candidates denied')
    expect(h.removals).toEqual([['guard-soundoffs/u/s1.jpg', 'guard-soundoffs/u/s2.jpg']])   // the recovery sweep removed, nothing of this run
    expect(callsTo('storage_retire_claim')).toHaveLength(0)
    expect(callsTo('selfie_retention_mark').map((m) => m.p_run_id)).toEqual([null, null])   // recovery mark, then the crash-path stamp
  })

  it('a recovery sweep stopped by the failure-rate abort after removing batch 1 still stamps those removals: exactly one mark with a null run id, and the run still reports the abort', async () => {
    enable()
    const stale = Array.from({ length: 200 }, (_, i) => `guard-soundoffs/u/s${i}.jpg`)
    world({ stale, candidates: names(5) })
    let removes = 0
    h.remove.mockImplementation(async (p: string[]) =>
      ++removes === 2 ? { data: null, error: { message: 'storage down' } } : { data: p.map((name) => ({ name })), error: null })
    await expect(run()).rejects.toThrow(/selfie retention aborted/)
    expect(h.removals).toHaveLength(2)                                            // batch 1 removed, batch 2 failed (50% > 20% -> abort)
    expect(callsTo('storage_retire_finish').filter((f) => (f.p_removed as boolean[]).some(Boolean))).toHaveLength(1)   // only batch 1 was finished (the settle's all-false finishes aside)
    expect(callsTo('selfie_retention_candidates')).toHaveLength(0)
    expect(callsTo('storage_retire_claim')).toHaveLength(0)
    expect(callsTo('selfie_retention_mark').map((m) => m.p_run_id)).toEqual([null])   // the earlier run's rows get stamped, once
  })

  it('the recovery mark itself failing after recovery removals: the crash-path null stamp is the only stamp that succeeds, and the original error propagates', async () => {
    enable()
    world({ stale: ['guard-soundoffs/u/s1.jpg', 'guard-soundoffs/u/s2.jpg'], candidates: names(2) })
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    let marks = 0
    h.rpc.mockImplementation(async (fn: string, args: Args) =>
      fn === 'selfie_retention_mark' && ++marks === 1 ? { data: null, error: { message: 'mark denied' } } : base(fn, args))
    await expect(run()).rejects.toThrow('mark rpc (recovery): mark denied')
    expect(h.removals).toHaveLength(1)
    expect(callsTo('selfie_retention_candidates')).toHaveLength(0)
    expect(callsTo('selfie_retention_mark').map((m) => m.p_run_id)).toEqual([null, null])   // failed recovery mark, then the crash-path stamp that works
    expect(marks).toBe(2)
  })

  it('the crash-path stamp is best effort: a failing mark does not replace the original error', async () => {
    enable()
    world({ candidates: names(120) })
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    let claims = 0
    let marks = 0
    h.rpc.mockImplementation(async (fn: string, args: Args) => {
      if (fn === 'storage_retire_claim' && ++claims === 2) return { data: null, error: { message: 'claim denied' } }
      if (fn === 'selfie_retention_mark' && ++marks === 2) throw new Error('mark exploded')   // the crash-path stamp (the recovery mark is the first)
      return base(fn, args)
    })
    await expect(run()).rejects.toThrow(/claim rpc \(batch \d+, \d+ ms\): claim denied/)
  })

  it('a clean run stamps once (the crash-path stamp does not double up)', async () => {
    enable()
    world({ candidates: names(2) })
    await run()
    expect(callsTo('selfie_retention_mark')).toHaveLength(2)
  })

  it('a claim rpc error fails the run after nothing was removed', async () => {
    enable()
    world({ candidates: names(2), claimError: true })
    await expect(run()).rejects.toThrow(/claim rpc \(batch \d+, \d+ ms\): claim denied/)
    expect(h.remove).not.toHaveBeenCalled()
  })

  it('aborts on a strict failure rate: 20+ attempts with more than 20% failing stops before the next claim and fails the run', async () => {
    enable()
    world({ candidates: names(300) })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    await expect(run()).rejects.toThrow(/selfie retention aborted/)
    expect(callsTo('storage_retire_claim')).toHaveLength(1)   // the first batch failed; no second claim was taken
    expect(callsTo('storage_retire_finish')).toHaveLength(0)
  })

  it('stops starting new batches at the time budget and says so', async () => {
    enable()
    world({ candidates: names(300) })
    const real = Date.now
    let t = 0
    vi.spyOn(Date, 'now').mockImplementation(() => (t += 100_000))
    try {
      const out = await run()
      expect(out.degraded).toBe(true)
      expect(String(out.degraded_detail)).toContain('time budget')
    } finally {
      vi.restoreAllMocks()
      Date.now = real
    }
  })
})

describe('batch cap', () => {
  it.each([
    ['500', 500], ['1', 1], ['2000', 2000], ['5000', MAX_BATCH_CAP], ['0', 1], ['-4', 1], ['abc', DEFAULT_BATCH_CAP], ['', DEFAULT_BATCH_CAP], [' 42 ', 42], ['12.5', DEFAULT_BATCH_CAP],
    [null, DEFAULT_BATCH_CAP], [undefined, DEFAULT_BATCH_CAP], [300, 300], [99999, MAX_BATCH_CAP],
  ])('parseBatchCap(%j) = %i', (raw, want) => {
    expect(parseBatchCap(raw)).toBe(want)
  })
  it('the cron passes the app_settings cap to the pre-filter and the default when the row is missing or garbage', async () => {
    enable()
    world({ candidates: [] })
    await run()
    expect(callsTo('selfie_retention_candidates')[0].p_limit).toBe(DEFAULT_BATCH_CAP)
    h.cap.data = { value: '99999' }
    h.rpc.mockClear()
    world({ candidates: [] })
    await run()
    expect(callsTo('selfie_retention_candidates')[0].p_limit).toBe(MAX_BATCH_CAP)
  })
})

describe('claim duration (#1856)', () => {
  it('ON: a claim that took 2,500 ms is reported as max_claim_ms and degrades the run with the figure', async () => {
    enable()
    world({ candidates: names(1), claimMs: 2500 })
    const out = await withClock(run)
    expect(out).toMatchObject({ max_claim_ms: 2500, degraded: true })
    expect(String(out.degraded_detail)).toContain('slowest claim batch took 2500 ms (limit 5000 ms)')
  })
  it('ON: a claim that took 1,900 ms is reported but does not degrade the run', async () => {
    enable()
    world({ candidates: names(1), claimMs: 1900 })
    const out = await withClock(run)
    expect(out.max_claim_ms).toBe(1900)
    expect(out.degraded).toBeUndefined()
  })
  it('ON: a run that claimed nothing reports max_claim_ms 0', async () => {
    enable()
    world({ candidates: [] })
    expect((await run()).max_claim_ms).toBe(0)
  })
  it('ON: a claim rpc that ERRORS after 5,100 ms fails the run and the error names the batch and the duration', async () => {
    enable()
    world({ candidates: names(1), claimError: true, claimMs: 5100 })
    await expect(withClock(run)).rejects.toThrow(/claim rpc \(batch 1, 5100 ms\): claim denied/)
    expect(h.remove).not.toHaveBeenCalled()
  })
})

describe('switched off: pending stale claims are visible (#2253)', () => {
  const off = () => { h.reg.data = { enabled: false }; h.reg.error = null }
  const stale = (n: number) => Array.from({ length: n }, (_, i) => `guard-soundoffs/u/s${i}.jpg`)

  it('3 stale names, the settle moves 1, 2 remain: recovered 1, stale_pending 2, degraded with the text, skipped kept, nothing removed or claimed', async () => {
    off()
    world({ stale: stale(3), staleAfter: stale(2), finish: () => 1, candidates: names(3) })
    const out = await run()
    expect(out).toEqual({
      skipped: true, reason: 'registry_disabled', recovered: 1, stale_pending: 2, marked: 2, degraded: true,
      degraded_detail: '2 retention claim(s) still hold a photo that was claimed but never removed; they are retried when retention is on',
    })
    expect(h.remove).not.toHaveBeenCalled()
    expect(callsTo('storage_retire_claim')).toEqual([])
    expect(callsTo('selfie_retention_candidates')).toEqual([])
  })
  it('0 pending: no degraded flag', async () => {
    off()
    world({ stale: stale(2), staleAfter: [], finish: () => 2 })
    const out = await run()
    expect(out).toEqual({ skipped: true, reason: 'registry_disabled', recovered: 2, stale_pending: 0, marked: 2 })
  })
  it('settle error path (i): the first finish moved 3, the second errors: the mark still runs (null run id), the finish error is rethrown', async () => {
    off()
    world({ stale: stale(150) })
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    let finishes = 0
    h.rpc.mockImplementation(async (fn: string, args: Args) => {
      if (fn === 'storage_retire_finish') return ++finishes === 1 ? { data: 3, error: null } : { data: null, error: { message: 'finish denied' } }
      return base(fn, args)
    })
    await expect(run()).rejects.toThrow('finish denied')
    expect(callsTo('selfie_retention_mark')).toEqual([{ p_run_id: null }])
    expect(h.remove).not.toHaveBeenCalled()
  })
  it('settle error path (iii): the first rpc errors, nothing moved: no mark call', async () => {
    off()
    world({})
    h.rpc.mockImplementation(async (fn: string) => (fn === 'storage_retire_stale_claims' ? { data: null, error: { message: 'stale denied' } } : { data: [], error: null }))
    await expect(run()).rejects.toThrow('stale denied')
    expect(callsTo('selfie_retention_mark')).toEqual([])
  })
})

describe('enabled: settle absent stale claims first (#2253)', () => {
  const stale = (n: number) => Array.from({ length: n }, (_, i) => `guard-soundoffs/u/s${i}.jpg`)

  it('the all-false finish runs BEFORE any storage.remove; the gone-object claim counts as recovered, the live one fails and keeps its claim', async () => {
    enable()
    world({
      stale: ['guard-soundoffs/u/gone.jpg', 'guard-soundoffs/u/live.jpg'], staleAfter: ['guard-soundoffs/u/live.jpg'],
      finish: (_n, removed) => (removed.some(Boolean) ? 0 : 1),
    })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    const out = await run()
    expect(h.calls.filter((c) => c.startsWith('rpc:') || c === 'remove').slice(0, 4)).toEqual([
      'rpc:storage_retire_stale_claims', 'rpc:storage_retire_finish', 'rpc:storage_retire_stale_claims', 'remove',
    ])
    expect(callsTo('storage_retire_finish')).toEqual([{ p_bucket: 'photos', p_names: ['guard-soundoffs/u/gone.jpg', 'guard-soundoffs/u/live.jpg'], p_removed: [false, false] }])
    expect(h.removals).toEqual([['guard-soundoffs/u/live.jpg']])
    expect(out).toMatchObject({ recovered: 1, deleted: 0, degraded: true })
    expect(out.failures).toEqual(['recovery 1: storage down'])
  })

  it('settle error path (i): more than 100 stale names, the first finish moved 3, the second errors: mark(null) is called and the finish error is rethrown', async () => {
    enable()
    world({ stale: stale(150), candidates: names(2) })
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    let finishes = 0
    h.rpc.mockImplementation(async (fn: string, args: Args) => {
      if (fn === 'storage_retire_finish') return ++finishes === 1 ? { data: 3, error: null } : { data: null, error: { message: 'finish denied' } }
      return base(fn, args)
    })
    await expect(run()).rejects.toThrow('finish denied')
    expect(callsTo('selfie_retention_mark')).toEqual([{ p_run_id: null }])
    expect(h.remove).not.toHaveBeenCalled()
  })

  it('settle error path (ii): the settle moved 2, then the stale re-read errors: mark(null) is called and the read error is rethrown', async () => {
    enable()
    world({ stale: stale(2), candidates: names(2), finish: () => 2 })
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    let reads = 0
    h.rpc.mockImplementation(async (fn: string, args: Args) =>
      fn === 'storage_retire_stale_claims' && ++reads === 2 ? { data: null, error: { message: 'reread denied' } } : base(fn, args))
    await expect(run()).rejects.toThrow('reread denied')
    expect(callsTo('selfie_retention_mark')).toEqual([{ p_run_id: null }])
  })

  it('settle error path (iii): the settle\'s first rpc errors, nothing moved: no mark call', async () => {
    enable()
    world({ candidates: names(2) })
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    h.rpc.mockImplementation(async (fn: string, args: Args) =>
      fn === 'storage_retire_stale_claims' ? { data: null, error: { message: 'stale denied' } } : base(fn, args))
    await expect(run()).rejects.toThrow('stale denied')
    expect(callsTo('selfie_retention_mark')).toEqual([])
  })

  it('accounting: 100 settled gone-object claims are NOT removal attempts, so 20 failing live removals are 20 of 20 and abort the run', async () => {
    enable()
    const gone = Array.from({ length: 100 }, (_, i) => `guard-soundoffs/u/gone${i}.jpg`)
    const live = Array.from({ length: 20 }, (_, i) => `guard-soundoffs/u/live${i}.jpg`)
    world({ stale: [...gone, ...live], staleAfter: live, finish: (_n, removed) => (removed.some(Boolean) ? 0 : removed.length === 100 ? 100 : 0) })
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    const sb = {
      rpc: (fn: string, args: unknown) => h.rpc(fn, args),
      storage: { from: () => ({ remove: (p: string[]) => h.remove(p) }) },
      from: () => ({ insert: (row: unknown) => h.insert(row) }),
    }
    const res = await runSelfieRetention(sb)
    expect(res).toMatchObject({ aborted: true, recovered: 100, deleted: 0 })
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith(live)
    expect(callsTo('storage_retire_claim')).toEqual([])
  })
})

describe('R1-B1: more gone-object stale claims than STALE_SWEEP_LIMIT', () => {
  // The stale rpc pages (absent objects first, STALE_SWEEP_LIMIT rows): a stateful ledger where an all-false finish settles only gone names.
  const ledger = (goneCount: number, liveCount: number, opts: { neverDrains?: boolean } = {}) => {
    const gone = new Set(Array.from({ length: goneCount }, (_, i) => `guard-soundoffs/u/gone${i}.jpg`))
    const live = Array.from({ length: liveCount }, (_, i) => `guard-soundoffs/u/live${i}.jpg`)
    world({ candidates: names(2) })
    const base = h.rpc.getMockImplementation() as (fn: string, args: Args) => Promise<unknown>
    h.rpc.mockImplementation(async (fn: string, args: Args) => {
      if (fn === 'storage_retire_stale_claims') {
        const page = opts.neverDrains ? [...gone] : [...gone, ...live]
        return { data: page.slice(0, 1000).map((name) => ({ bucket_id: 'photos', name })), error: null }
      }
      if (fn === 'storage_retire_finish' && (args.p_removed as boolean[]).every((v) => !v)) {
        if (opts.neverDrains) return { data: (args.p_names as string[]).length, error: null }
        let n = 0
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

  it('enabled: 1,100 gone + 20 failing live: every gone claim is settled before any storage.remove, recovered 1100, 20 of 20 aborts, deleted 0', async () => {
    const { gone, live } = ledger(1100, 20)
    h.remove.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    const res = await runSelfieRetention(bareSb())
    expect(res).toMatchObject({ aborted: true, recovered: 1100, deleted: 0 })
    expect(gone.size).toBe(0)
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith(live)
    const lastFinish = Math.max(...h.rpc.mock.calls.map((c, i) => (c[0] === 'storage_retire_finish' ? h.rpc.mock.invocationCallOrder[i] : 0)))
    expect(h.remove.mock.invocationCallOrder[0]).toBeGreaterThan(lastFinish)
    expect(callsTo('storage_retire_claim')).toEqual([])
  })

  it('switched off: 1,100 gone + 20 live: recovered 1100, stale_pending 20, nothing removed', async () => {
    h.reg.data = { enabled: false }; h.reg.error = null
    ledger(1100, 20)
    const out = await run()
    expect(out).toMatchObject({ skipped: true, reason: 'registry_disabled', recovered: 1100, stale_pending: 20, degraded: true })
    expect(h.remove).not.toHaveBeenCalled()
  })

  it('the pass cap stops a stale list that never drains: MAX settle passes, MAX + 1 reads, then the switched-off run reports what is left', async () => {
    h.reg.data = { enabled: false }; h.reg.error = null
    ledger(1500, 0, { neverDrains: true })
    const out = await run()
    expect(callsTo('storage_retire_stale_claims')).toHaveLength(STALE_SETTLE_MAX_PASSES + 1)
    expect(out).toMatchObject({ recovered: STALE_SETTLE_MAX_PASSES * 1000, stale_pending: 1000 })
  })
})
