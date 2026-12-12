// app/api/cron/ai-grammar-batch-submit/__tests__/route.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const assertCronAuth = vi.hoisted(() => vi.fn(() => null))
const hasAdminClient = vi.hoisted(() => vi.fn(() => true))
const batchesCreate = vi.hoisted(() => vi.fn())
const reserveRuns = vi.hoisted(() => vi.fn())
const getGrammarModes = vi.hoisted(() => vi.fn())
const grammarConfigured = vi.hoisted(() => vi.fn(() => true))
const sdkConstructed = vi.hoisted(() => vi.fn())
// Lease-predicate capture: the exact `.or(...)` filter string the acquire sent, the
// owner the release scoped itself to, and injectable lease-write errors.
let acquireOrFilter: string | null = null
let releaseOwnerArg: unknown = undefined
let leaseAcquireError: string | null = null
let leaseReleaseError: string | null = null
let leaseRow: { owner: string | null; expires_at: string | null } = { owner: null, expires_at: null }
let batchRows: Record<string, unknown>[] = []
let runRows: Record<string, unknown>[] = []
let lostLeaseSim = false
let failCreateAttemptedWrite = false
// Codex recheck 2 finding 1: lets a test force the pre-create run read (the
// `.error` this finding requires being checked) to come back failed, and
// lets a test force the `ai_grammar_fail_batch` RPC to fail so the
// confirmed-4xx path's "leave the batch in its prior state" behaviour is
// actually exercised, not just assumed.
let failRunsRead = false
let failBatchRpcError = false
let failBatchCalls: Record<string, unknown>[] = []
// Kinds that have candidate rows this run (default: CI only).
let candidateKinds: string[] = ['ci']
// Which API key each batches.create was made with (the mock instance records its constructor apiKey).
const createKeys = vi.hoisted((): { apiKey: string | undefined }[] => [])

vi.mock('@/lib/cron/auth', () => ({ assertCronAuth }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient,
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'ai_grammar_job_leases') {
        return {
          update: (patch: Record<string, unknown>) => ({
            // Acquire: .update({owner, expires_at}).eq('job', LEASE_JOB).or(...).select('job').maybeSingle()
            // Release: .update({owner: null}).eq('job', LEASE_JOB).eq('owner', owner) — bare-awaited, no
            // .select(). Both chain off the SAME first .eq('job', ...) call, so it must return an object
            // exposing both continuations — Codex recheck 2 finding 6c: the release leg used to be
            // `eq: () => ({ then: undefined })`, a non-thenable stub that never actually mutated
            // `leaseRow`, so no test could ever observe a lease being released.
            eq: (_col: string, jobVal: unknown) => ({
              or: (filter: string) => ({
                select: () => ({
                  maybeSingle: async () => {
                    acquireOrFilter = filter
                    if (leaseAcquireError) return { data: null, error: { message: leaseAcquireError } }
                    if (leaseRow.owner) return { data: null, error: null }
                    leaseRow = { owner: patch.owner as string, expires_at: patch.expires_at as string }
                    return { data: { job: jobVal }, error: null }
                  },
                }),
              }),
              eq: (_col2: string, ownerVal: unknown) => ({
                then: (resolve: (r: unknown) => void) => {
                  releaseOwnerArg = ownerVal
                  if (leaseReleaseError) return resolve({ error: { message: leaseReleaseError } })
                  if (leaseRow.owner === ownerVal) leaseRow = { owner: null, expires_at: null }
                  resolve({ error: null })
                },
              }),
            }),
          }),
          // The mid-run lease-ownership re-check: .select('owner').eq('job',...).eq('owner', owner).maybeSingle()
          select: () => ({
            eq: () => ({
              eq: (_col: string, v: unknown) => ({
                maybeSingle: async () => ({ data: lostLeaseSim ? null : (leaseRow.owner === v ? { owner: leaseRow.owner } : null), error: null }),
              }),
            }),
          }),
        }
      }
      if (table === 'ai_grammar_batches') {
        return {
          insert: (row: Record<string, unknown>) => ({ select: () => ({ single: async () => { const r = { id: `batch-${batchRows.length}`, ...row }; batchRows.push(r); return { data: r, error: null } } }) }),
          update: (patch: Record<string, unknown>) => ({
            eq: async (col: string, v: unknown) => {
              if (failCreateAttemptedWrite && 'create_attempted_at' in patch) return { error: { message: 'simulated write failure' } }
              const r = batchRows.find((x: any) => x.id === v); if (r) Object.assign(r, patch); return { error: null }
            },
          }),
        }
      }
      if (table === 'ai_grammar_runs') {
        // Fetched by batch_id, never .in() of many ids (P2-11). Codex recheck
        // 2 finding 1 moved the confirmed-4xx rejection's per-run release
        // out of this table entirely (now the single `ai_grammar_fail_batch`
        // RPC, mocked above) — this table needs only ever a SELECT in this
        // route, never an `.update()`, so this mock intentionally exposes
        // none (Codex recheck 2 finding 6c: the mock must match the real
        // call chains, and the real code no longer makes that call).
        return { select: () => ({ eq: () => ({ eq: async () => (failRunsRead ? { data: null, error: { message: 'simulated read failure' } } : { data: runRows, error: null }) }) }) }
      }
      return {}
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'ai_grammar_batch_candidates') {
        return { data: candidateKinds.includes(args.p_kind as string) ? [{ report_id: 'r1', fields: { what_text: 'x' } }] : [], error: null }
      }
      if (fn === 'ai_grammar_fail_batch') {
        failBatchCalls.push(args)
        if (failBatchRpcError) return { data: null, error: { message: 'simulated fail_batch failure' } }
        const r = batchRows.find((x: any) => x.id === args.p_batch_id)
        if (r) Object.assign(r, { status: 'failed', error: args.p_error })
        for (const run of runRows) Object.assign(run, { outcome: 'error', error_code: args.p_error_code, cost_usd: 0 })
        return { data: [{ released_count: runRows.length, released_usd: 0 }], error: null }
      }
      return { data: null, error: null }
    },
  }),
}))
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes, grammarConfigured }))
vi.mock('@/lib/ai-grammar/budget', () => ({ reserveRuns }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    apiKey: string | undefined
    constructor(opts?: { apiKey?: string }) { this.apiKey = opts?.apiKey; sdkConstructed(opts?.apiKey) }
    messages = { batches: { create: (...a: unknown[]) => { createKeys.push({ apiKey: this.apiKey }); return batchesCreate(...a) } } }
  },
}))

import { GET } from '../route'
import { resetClientCache } from '@/lib/ai-grammar/keys'

beforeEach(() => {
  vi.clearAllMocks()
  createKeys.length = 0
  candidateKinds = ['ci']
  resetClientCache()
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-main')
  vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
  leaseRow = { owner: null, expires_at: null }
  batchRows = []
  runRows = [{ id: 'run-1', sent_texts: { what_text: 'x' } }]
  lostLeaseSim = false
  failCreateAttemptedWrite = false
  failRunsRead = false
  failBatchRpcError = false
  failBatchCalls = []
  acquireOrFilter = null
  releaseOwnerArg = undefined
  leaseAcquireError = null
  leaseReleaseError = null
  grammarConfigured.mockReturnValue(true)
  getGrammarModes.mockResolvedValue({ ci_review: 'on', uir_review: 'off' })
  reserveRuns.mockResolvedValue({ status: 'reserved', runIds: ['run-1'] })
  batchesCreate.mockResolvedValue({ id: 'msgbatch_123' })
})

const req = () => new Request('http://localhost/api/cron/ai-grammar-batch-submit')

describe('ai-grammar-batch-submit', () => {
  it('lease already held ⇒ skips without calling reserveRuns', async () => {
    leaseRow = { owner: 'someone-else', expires_at: new Date(Date.now() + 60_000).toISOString() }
    const res = await GET(req())
    const body = await res.json()
    expect(body.skipped).toBe(true)
    expect(reserveRuns).not.toHaveBeenCalled()
  })
  it('pilot mode never batches — only Everyone does', async () => {
    getGrammarModes.mockResolvedValue({ ci_review: 'pilot', uir_review: 'off' })
    await GET(req())
    expect(reserveRuns).not.toHaveBeenCalled()
  })
  it('intent-first: a batches row exists BEFORE the create call, with create_attempted_at stamped', async () => {
    await GET(req())
    expect(batchRows[0]).toMatchObject({ status: 'submitted', anthropic_batch_id: 'msgbatch_123' })
    expect(batchRows[0].create_attempted_at).toBeTruthy()
    // Step 6 mutation 12: the durable pre-create write carries the full batch identity.
    expect(batchRows[0].request_count).toBe(1)
    expect(batchRows[0].first_custom_id).toBe('run-1')
  })
  it('Codex recheck 2 finding 7a: the create call disables SDK transport retries (maxRetries: 0)', async () => {
    await GET(req())
    expect(batchesCreate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ maxRetries: 0 }))
  })
  it('a confirmed 4xx marks the batch failed and zeroes the reserved runs', async () => {
    batchesCreate.mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }))
    const res = await GET(req())
    const body = await res.json()
    expect(batchRows[0].status).toBe('failed')
    expect(body.failedBatches).toBe(1)
  })
  it('a network/5xx/unknown failure marks the batch unknown WITHOUT releasing the reservation', async () => {
    batchesCreate.mockRejectedValue(new Error('ECONNRESET'))
    const res = await GET(req())
    const body = await res.json()
    expect(batchRows[0].status).toBe('unknown')
    expect(body.unknownBatches).toBe(1)
  })
  it('budget paused ⇒ the batch row is marked failed with a clear reason, no create call', async () => {
    reserveRuns.mockResolvedValue({ status: 'paused' })
    await GET(req())
    expect(batchesCreate).not.toHaveBeenCalled()
    expect(batchRows[0].status).toBe('failed')
  })
  it('P1-5 + B15 review: lease lost before create ⇒ NEVER calls create, and the batch is failed ATOMICALLY (reservations released now — create provably never ran), not parked as unknown', async () => {
    lostLeaseSim = true
    const res = await GET(req())
    const body = await res.json()
    expect(batchesCreate).not.toHaveBeenCalled()
    expect(failBatchCalls).toEqual([expect.objectContaining({ p_batch_id: batchRows[0].id, p_error_code: 'batch_never_created' })])
    expect(batchRows[0].status).toBe('failed')
    expect(runRows[0]).toMatchObject({ outcome: 'error', cost_usd: 0 })
    expect(body.failedBatches).toBe(1)
    expect(body.unknownBatches).toBe(0)
  })
  it('B15 review: lease lost + the ai_grammar_fail_batch RPC failing ⇒ the error is checked (logged), the batch is NOT marked failed/unknown by a partial write, and it is not counted as failed', async () => {
    lostLeaseSim = true
    failBatchRpcError = true
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET(req())
    const body = await res.json()
    expect(batchesCreate).not.toHaveBeenCalled()
    expect(batchRows[0].status).toBe('preparing')
    expect(body.failedBatches).toBe(0)
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('ai_grammar_fail_batch failed'), expect.objectContaining({ batchId: expect.anything(), error: expect.objectContaining({ message: 'simulated fail_batch failure' }) }))
    errSpy.mockRestore()
  })
  it.each([400, 401, 403, 404, 413, 422, 429])('B15 review: HTTP %i is a confirmed rejection ⇒ failed + released', async (status) => {
    batchesCreate.mockRejectedValue(Object.assign(new Error('rejected'), { status }))
    const res = await GET(req())
    const body = await res.json()
    expect(batchRows[0].status).toBe('failed')
    expect(failBatchCalls[0]).toMatchObject({ p_error_code: `batch_create_${status}` })
    expect(body.failedBatches).toBe(1)
  })
  it.each([408, 409, 418, 499, 500, 502, 503, 529])('B15 review: HTTP %i is AMBIGUOUS (the provider may have accepted) ⇒ unknown, reservation kept, never released', async (status) => {
    batchesCreate.mockRejectedValue(Object.assign(new Error('ambiguous'), { status }))
    const res = await GET(req())
    const body = await res.json()
    expect(batchRows[0].status).toBe('unknown')
    expect(failBatchCalls).toHaveLength(0)
    expect(body.unknownBatches).toBe(1)
  })
  it('P1-5: the create_attempted_at write itself failing ⇒ NEVER calls create, batch stays "preparing" (create_attempted_at still null) for the stale-preparing reconciler to find later', async () => {
    failCreateAttemptedWrite = true
    await GET(req())
    expect(batchesCreate).not.toHaveBeenCalled()
    expect(batchRows[0].status).toBe('preparing')
    expect(batchRows[0].create_attempted_at).toBeUndefined()
  })
  it('Codex recheck 2 finding 1: the pre-create run read failing (`.error` set) ⇒ NEVER calls create, batch stays "preparing"', async () => {
    failRunsRead = true
    await GET(req())
    expect(batchesCreate).not.toHaveBeenCalled()
    expect(batchRows[0].status).toBe('preparing')
  })
  it('Codex recheck 2 finding 1: ai_grammar_fail_batch RPC failing on a confirmed 4xx ⇒ the batch is left in its PRIOR ("preparing") state, never partially marked failed', async () => {
    batchesCreate.mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }))
    failBatchRpcError = true
    const res = await GET(req())
    const body = await res.json()
    expect(batchRows[0].status).toBe('preparing')
    expect(body.failedBatches).toBe(0)
  })
  it('NOT CONFIGURED: no key + switch on ⇒ skipped, no lease, no SDK construction, no reservation, no create', async () => {
    grammarConfigured.mockReturnValue(false)
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ skipped: true, reason: 'not configured' })
    expect(acquireOrFilter).toBeNull() // the lease was never even attempted
    expect(sdkConstructed).not.toHaveBeenCalled()
    expect(getGrammarModes).not.toHaveBeenCalled()
    expect(reserveRuns).not.toHaveBeenCalled()
    expect(batchesCreate).not.toHaveBeenCalled()
  })
  it('LEASE PREDICATE: acquire filters exactly (owner is null or expires_at < now) — the predicate races 5/5b prove', async () => {
    await GET(req())
    expect(acquireOrFilter).toMatch(/^owner\.is\.null,expires_at\.lt\.\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })
  it('LEASE RELEASE is owner-scoped: it releases with the owner the acquire wrote', async () => {
    await GET(req())
    expect(typeof releaseOwnerArg).toBe('string')
    expect(releaseOwnerArg).toBeTruthy()
    expect(leaseRow.owner).toBeNull() // released — proves the .eq('owner', owner) release actually matched
  })
  it('a lease ACQUIRE error is a failed run (never mistaken for "lease held") and does no work', async () => {
    leaseAcquireError = 'boom'
    const res = await GET(req())
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(reserveRuns).not.toHaveBeenCalled()
    expect(batchesCreate).not.toHaveBeenCalled()
  })
  it('a lease RELEASE error is logged, never swallowed silently, and does not fail the completed run', async () => {
    leaseReleaseError = 'release boom'
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('lease release failed'), expect.objectContaining({ error: expect.objectContaining({ message: 'release boom' }) }))
    errSpy.mockRestore()
  })

  describe('per-kind API key (ANTHROPIC_API_KEY_UIR)', () => {
    beforeEach(() => {
      getGrammarModes.mockResolvedValue({ ci_review: 'on', uir_review: 'on' })
      candidateKinds = ['ci', 'uir']
    })
    it('a UIR batch is created with the UIR key and a CI batch with the main key', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
      await GET(req())
      // REVIEW_KINDS order: ci first, then uir.
      expect(createKeys.map((c) => c.apiKey)).toEqual(['sk-ant-test-main', 'sk-ant-test-uir'])
    })
    it('the reservation of each kind carries the key its batch is created with (so rows are attributed from submit)', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
      await GET(req())
      expect(reserveRuns.mock.calls.map((c) => [c[2][0].kind, c[2][0].apiKey])).toEqual([['ci', 'main'], ['uir', 'uir']])
    })
    it('UIR key unset ⇒ the UIR batch is reserved with the MAIN key (not guessed as uir later)', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
      await GET(req())
      expect(reserveRuns.mock.calls.map((c) => [c[2][0].kind, c[2][0].apiKey])).toEqual([['ci', 'main'], ['uir', 'main']])
    })
    it('UIR key unset or blank ⇒ both batches use the main key', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY_UIR', '  ')
      await GET(req())
      expect(createKeys.map((c) => c.apiKey)).toEqual(['sk-ant-test-main', 'sk-ant-test-main'])
    })
  })
})
