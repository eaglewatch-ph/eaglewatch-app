// app/api/cron/ai-grammar-batch-collect/__tests__/route.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const assertCronAuth = vi.hoisted(() => vi.fn(() => null))
const batchesRetrieve = vi.hoisted(() => vi.fn())
const batchesResults = vi.hoisted(() => vi.fn())
const batchesList = vi.hoisted(() => vi.fn())
const finalizeRun = vi.hoisted(() => vi.fn())
const insertChecks = vi.hoisted(() => vi.fn())
const evaluateBudgetAlerts = vi.hoisted(() => vi.fn())
const grammarConfigured = vi.hoisted(() => vi.fn(() => true))
const sdkConstructed = vi.hoisted(() => vi.fn())
let acquireOrFilter: string | null = null
let releaseOwnerArg: unknown = undefined
let leaseAcquireError: string | null = null
let leaseReleaseError: string | null = null
let leaseRow: { owner: string | null } = { owner: null }
let batches: Record<string, unknown>[] = []
let runs: Record<string, unknown>[] = []
let unknownBatches: Record<string, unknown>[] = []
let stalePreparingBatches: Record<string, unknown>[] = []
// Codex recheck finding 2: lets a test force the NEXT run lookup, or the
// NEXT direct run update (the canceled/expired path), to come back as a
// real `{ error }` result — not a thrown rejection — proving the route
// treats a resolved Supabase failure as a processing failure, distinct from
// "no row found".
let runLookupError: string | null = null
let runUpdateError: string | null = null
// Codex recheck 2 finding 1: lets a test force the `ai_grammar_fail_batch`
// RPC (the never-attempted-preparing release path) to fail, proving the
// batch is left 'preparing' rather than partially released.
let failBatchRpcError = false
// B15 review fixes: runs the provider never returned a result for (head-count
// of outcome=pending rows at the end), plus failure injection for the head
// count, the end-batch RPC, and the three batch-table reads.
let pendingLeft = 0
let headCountError: string | null = null
let endBatchRpcError: string | null = null
let toProcessError: string | null = null
let stalePreparingError: string | null = null
let unknownReadError: string | null = null
let endBatchCalls: Record<string, unknown>[] = []
// The run rows' api_key at the instant ai_grammar_end_batch is called, and the batch-wide key write (R4-B2).
let runKeysAtEnd: unknown[] = []
let batchKeyWriteError: string | null = null
let kindLookupError: string | null = null
// Which API key each SDK call was made with (the mock instance records its constructor apiKey).
const sdkCalls = vi.hoisted((): { op: string; apiKey: string | undefined }[] => [])

/** Mimics the SDK's APIPromise-is-also-an-async-iterable shape the route
 *  relies on: `for await (const x of client.messages.batches.list(...))`
 *  with NO separate `await` beforehand (Codex P1-6 — every page consumed). */
function asyncIterableOf(items: unknown[]) {
  return { [Symbol.asyncIterator]: async function* () { for (const it of items) yield it } }
}

vi.mock('@/lib/cron/auth', () => ({ assertCronAuth }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'ai_grammar_job_leases') {
        return { update: (patch: Record<string, unknown>) => ({ eq: () => ({
          or: (filter: string) => ({ select: () => ({ maybeSingle: async () => {
            acquireOrFilter = filter
            if (leaseAcquireError) return { data: null, error: { message: leaseAcquireError } }
            if (leaseRow.owner) return { data: null, error: null }
            leaseRow = { owner: patch.owner as string }
            return { data: { job: 'batch_collect' }, error: null }
          } }) }),
          // Owner-scoped release: .update({owner:null}).eq('job', J).eq('owner', owner) — bare-awaited.
          eq: (_c: string, ownerVal: unknown) => ({ then: (resolve: (r: unknown) => void) => {
            releaseOwnerArg = ownerVal
            if (leaseReleaseError) return resolve({ error: { message: leaseReleaseError } })
            if (leaseRow.owner === ownerVal) leaseRow = { owner: null }
            resolve({ error: null })
          } }),
        }) }) }
      }
      if (table === 'ai_grammar_batches') {
        return {
          select: () => ({
            in: async () => (toProcessError ? { data: null, error: { message: toProcessError } } : { data: batches, error: null }),
            // `.eq()` must be BOTH awaitable directly (the unknown-batch
            // reconciliation read: `.select(...).eq('status','unknown')`)
            // AND chainable with `.lt()` (the stale-preparing read:
            // `.select(...).eq('status','preparing').lt('created_at', ...)`)
            // — a real `then` makes it a proper thenable for the first shape
            // without breaking the second.
            eq: (col: string, v: unknown) => {
              if (col === 'status' && v === 'unknown') {
                return { then: (resolve: (r: unknown) => void) => resolve(unknownReadError ? { data: null, error: { message: unknownReadError } } : { data: unknownBatches, error: null }) }
              }
              if (col === 'status' && v === 'preparing') {
                return { lt: async () => (stalePreparingError ? { data: null, error: { message: stalePreparingError } } : { data: stalePreparingBatches, error: null }) }
              }
              return { lt: async () => ({ data: [], error: null }), then: (resolve: (r: unknown) => void) => resolve({ data: [], error: null }) }
            },
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: (_col: string, v: unknown) => {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const findRow = () => batches.find((b: any) => b.id === v) ?? stalePreparingBatches.find((b: any) => b.id === v) ?? unknownBatches.find((b: any) => b.id === v)
              return {
                or: () => ({ select: () => ({ maybeSingle: async () => { const r = findRow(); if (r) Object.assign(r, patch); return { data: r ? { id: v } : null, error: null } } }) }),
                eq: (col2: string, v2: unknown) => ({
                  // The adoption write: .update({...}).eq('id', b.id).eq('status','unknown').select('id').maybeSingle()
                  select: () => ({
                    maybeSingle: async () => {
                      const r = findRow()
                      // eslint-disable-next-line @typescript-eslint/no-explicit-any
                      if (!r || (r as any)[col2] !== v2) return { data: null, error: null }
                      Object.assign(r, patch)
                      return { data: { id: v }, error: null }
                    },
                  }),
                  // The finding-1 stale-preparing-to-unknown write:
                  // .update({...}).eq('id', b.id).eq('status', 'preparing') —
                  // bare-awaited, no `.select()`. Same eligibility check as
                  // the adoption path above, just resolved through `then`
                  // instead of `.maybeSingle()`.
                  then: (resolve: (r: unknown) => void) => {
                    const r = findRow()
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    if (r && (r as any)[col2] === v2) Object.assign(r, patch)
                    resolve({ error: null })
                  },
                }),
                // Codex recheck finding 8: a plain `.update(patch).eq(col, v)`
                // with NO further chaining (the "not yet ended -> submitted"
                // revert, the lookup-failure revert, the mark-'ended' write,
                // and the stale-preparing "never attempted" release) must
                // actually mutate state when bare-awaited. The original
                // `then: undefined` made every one of these a silent no-op,
                // so several tests only "passed" because a fixture's initial
                // value already happened to match the expected result.
                then: (resolve: (r: unknown) => void) => { const r = findRow(); if (r) Object.assign(r, patch); resolve({ error: null }) },
              }
            },
          }),
        }
      }
      if (table === 'ai_grammar_runs') {
        return {
          // The per-result run lookup:
          // `.select(...).eq('id', runId).eq('batch_id', b.id).maybeSingle()`.
          // (The stale-preparing "never attempted" release no longer reads
          // this table directly — Codex recheck 2 finding 1 moved it to the
          // single `ai_grammar_fail_batch` RPC below, mocked separately.)
          select: (_cols?: string, opts?: { count?: string; head?: boolean }) => ({
            eq: () => ({
              // The batch-kind lookup: .select('kind').eq('batch_id', id).limit(1).maybeSingle()
              limit: () => ({
                maybeSingle: async () => (kindLookupError
                  ? { data: null, error: { message: kindLookupError } }
                  : { data: runs[0] ? { kind: (runs[0] as { kind: string }).kind } : null, error: null }),
              }),
              eq: () => {
                // The end-of-batch head count: .select('id', { count: 'exact', head: true }).eq('batch_id', …).eq('outcome', 'pending').
                if (opts?.head) {
                  return { then: (resolve: (r: unknown) => void) => resolve(headCountError ? { count: null, error: { message: headCountError } } : { count: pendingLeft, error: null }) }
                }
                const resolved = () => {
                  if (runLookupError) { const msg = runLookupError; runLookupError = null; return { data: null, error: { message: msg } } }
                  return { data: runs, error: null }
                }
                return {
                  maybeSingle: async () => {
                    const r = resolved()
                    return r.error ? r : { data: (r.data as unknown[])[0] ?? null, error: null }
                  },
                  then: (resolve: (r: unknown) => void) => resolve(resolved()),
                }
              },
            }),
          }),
          // The direct expired/canceled update:
          // `.update({...}).eq('id', run.id).eq('outcome', 'pending')`.
          update: (patch: Record<string, unknown>) => ({
            eq: (_col: string, v: unknown) => ({
              eq: async (col2: string, v2: unknown) => {
                // The batch-wide key write before ending leftovers: .update({ api_key }).eq('batch_id', id).eq('outcome', 'pending').
                if (_col === 'batch_id') {
                  if (batchKeyWriteError) { const msg = batchKeyWriteError; batchKeyWriteError = null; return { error: { message: msg } } }
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  for (const r of runs as any[]) if ((r.outcome ?? 'pending') === v2) Object.assign(r, patch)
                  return { error: null }
                }
                if (runUpdateError) { const msg = runUpdateError; runUpdateError = null; return { error: { message: msg } } }
                const r = runs.find((x: any) => x.id === v)
                // Honour the route's guard: `.eq('outcome','pending')` only matches a still-pending row.
                if (r && (col2 !== 'outcome' || (r as any).outcome === v2 || (r as any).outcome === undefined)) Object.assign(r, patch)
                return { error: null }
              },
            }),
          }),
        }
      }
      return {}
    },
    // Codex recheck 2 finding 1: the never-attempted-preparing release path
    // now goes through this RPC (not a direct table read/update), so the
    // fixture must actually mutate the matching fixture row on success and
    // support `failBatchRpcError` for the failure-injection test below.
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'ai_grammar_fail_batch') {
        if (failBatchRpcError) return { data: null, error: { message: 'simulated fail_batch failure' } }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const r = ([...batches, ...stalePreparingBatches, ...unknownBatches] as any[]).find((b) => b.id === args.p_batch_id)
        if (r) Object.assign(r, { status: 'failed', error: args.p_error })
        return { data: [{ released_count: 0, released_usd: 0 }], error: null }
      }
      if (fn === 'ai_grammar_end_batch') {
        endBatchCalls.push(args)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        runKeysAtEnd = (runs as any[]).map((r) => [r.id, r.api_key])
        if (endBatchRpcError) return { data: null, error: { message: endBatchRpcError } }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const r = (batches as any[]).find((b) => b.id === args.p_batch_id)
        if (r) Object.assign(r, { status: 'ended' })
        return { data: [{ released_count: pendingLeft, released_usd: 0 }], error: null }
      }
      return { data: null, error: null }
    },
  }),
}))
vi.mock('@/lib/ai-grammar/store', () => ({ finalizeRun, insertChecks }))
vi.mock('@/lib/ai-grammar/budget', () => ({ evaluateBudgetAlerts }))
vi.mock('@/lib/ai-grammar/settings', () => ({ grammarConfigured }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    apiKey: string | undefined
    constructor(opts?: { apiKey?: string }) { this.apiKey = opts?.apiKey; sdkConstructed(opts?.apiKey) }
    messages = {
      batches: {
        retrieve: (...a: unknown[]) => { sdkCalls.push({ op: 'retrieve', apiKey: this.apiKey }); return batchesRetrieve(...a) },
        results: (...a: unknown[]) => { sdkCalls.push({ op: 'results', apiKey: this.apiKey }); return batchesResults(...a) },
        list: (...a: unknown[]) => { sdkCalls.push({ op: 'list', apiKey: this.apiKey }); return batchesList(...a) },
      },
    }
  },
}))

import { GET } from '../route'
import { resetClientCache } from '@/lib/ai-grammar/keys'

const NOW = Date.now()

beforeEach(() => {
  vi.clearAllMocks()
  sdkCalls.length = 0
  kindLookupError = null
  resetClientCache()
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-main')
  vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
  leaseRow = { owner: null }
  batches = [{ id: 'b1', anthropic_batch_id: 'msgbatch_1', status: 'submitted', claimed_at: null, lookup_failures: 0, created_at: new Date(NOW).toISOString() }]
  runs = [{ id: 'run-1', kind: 'uir', model: 'claude-sonnet-5', sent_texts: { what_text: 'nakita' }, report_id: 'r1' }]
  unknownBatches = []
  stalePreparingBatches = []
  runLookupError = null
  runUpdateError = null
  failBatchRpcError = false
  pendingLeft = 0
  headCountError = null
  endBatchRpcError = null
  toProcessError = null
  stalePreparingError = null
  unknownReadError = null
  endBatchCalls = []
  runKeysAtEnd = []
  batchKeyWriteError = null
  acquireOrFilter = null
  releaseOwnerArg = undefined
  leaseAcquireError = null
  leaseReleaseError = null
  grammarConfigured.mockReturnValue(true)
  batchesRetrieve.mockResolvedValue({ processing_status: 'in_progress' })
  batchesList.mockReturnValue(asyncIterableOf([]))
})

const req = () => new Request('http://localhost/api/cron/ai-grammar-batch-collect')

describe('ai-grammar-batch-collect', () => {
  it('not yet ended ⇒ goes back to submitted, no results call', async () => {
    await GET(req())
    expect(batches[0].status).toBe('submitted')
    expect(batchesResults).not.toHaveBeenCalled()
  })
  it('ended + succeeded ⇒ inserts checks with the run\'s real report_id and finalises at 50% (batch:true)', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{
      custom_id: 'run-1',
      result: { type: 'succeeded', message: { stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'text', text: JSON.stringify({ who_text: null, what_text: { text: 'Seen.', categories: ['clarity'] }, where_text: null, why_text: null, how_text: null, actions_taken: null }) }] } },
    }])
    await GET(req())
    expect(insertChecks).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ report_id: 'r1' })]))
    expect(finalizeRun).toHaveBeenCalledWith('run-1', 'claude-sonnet-5', expect.objectContaining({ outcome: 'ok', batch: true }), { skipAlerts: true })
    expect(batches[0].status).toBe('ended')
  })
  // MUTATION: revert prompt.ts to the strict `fv.text !== original` compare → finalized invalid_output, nothing inserted.
  it('CRLF (pilot blocker): an LF echo of an unchanged CRLF field is a valid result — the check stores the original bytes', async () => {
    const original = 'Guard saw the suspect.\r\nHe ran to Gate 2.'
    runs = [{ id: 'run-1', kind: 'uir', model: 'claude-sonnet-5', sent_texts: { what_text: original }, report_id: 'r1' }]
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{
      custom_id: 'run-1',
      result: { type: 'succeeded', message: { stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'text', text: JSON.stringify({ who_text: null, what_text: { text: 'Guard saw the suspect.\nHe ran to Gate 2.', categories: [] }, where_text: null, why_text: null, how_text: null, actions_taken: null }) }] } },
    }])
    await GET(req())
    expect(insertChecks).toHaveBeenCalledWith([expect.objectContaining({ field: 'what_text', original_text: original, suggested_text: original, categories: [] })])
    expect(finalizeRun).toHaveBeenCalledWith('run-1', 'claude-sonnet-5', expect.objectContaining({ outcome: 'ok' }), { skipAlerts: true })
  })
  it('P2-16: a succeeded envelope whose message stop_reason is "refusal" ⇒ finalizes REFUSED, never generic invalid_output', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{
      custom_id: 'run-1',
      result: { type: 'succeeded', message: { stop_reason: 'refusal', stop_details: { category: 'cyber' }, usage: { input_tokens: 10, output_tokens: 5 }, content: [] } },
    }])
    await GET(req())
    expect(finalizeRun).toHaveBeenCalledWith('run-1', 'claude-sonnet-5', expect.objectContaining({ outcome: 'refused', errorCode: 'refusal:cyber', batch: true }), { skipAlerts: true })
    expect(insertChecks).not.toHaveBeenCalled()
  })
  it('P2-16: a succeeded envelope whose message stop_reason is "max_tokens" ⇒ finalizes TRUNCATED, never accepted as complete', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{
      custom_id: 'run-1',
      result: { type: 'succeeded', message: { stop_reason: 'max_tokens', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: '{"who_text":' }] } },
    }])
    await GET(req())
    expect(finalizeRun).toHaveBeenCalledWith('run-1', 'claude-sonnet-5', expect.objectContaining({ outcome: 'truncated', errorCode: 'max_tokens', batch: true }), { skipAlerts: true })
    expect(insertChecks).not.toHaveBeenCalled()
  })
  it('P1-5: insertChecks throwing mid-results ⇒ the batch is NOT marked ended (left collecting for a retry)', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{
      custom_id: 'run-1',
      result: { type: 'succeeded', message: { stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify({ who_text: null, what_text: { text: 'Seen.', categories: ['clarity'] }, where_text: null, why_text: null, how_text: null, actions_taken: null }) }] } },
    }])
    insertChecks.mockRejectedValueOnce(new Error('db exploded'))
    await GET(req())
    expect(batches[0].status).toBe('collecting') // NOT 'ended'
  })
  it('recheck finding 2: finalizeRun REJECTING (its new throw-on-error contract) ⇒ the batch is NOT marked ended, and the run reports degraded', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{
      custom_id: 'run-1',
      result: { type: 'succeeded', message: { stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify({ who_text: null, what_text: { text: 'Seen.', categories: ['clarity'] }, where_text: null, why_text: null, how_text: null, actions_taken: null }) }] } },
    }])
    finalizeRun.mockRejectedValueOnce(new Error('finalizeRun failed for run run-1: connection reset'))
    const res = await GET(req())
    expect(batches[0].status).toBe('collecting') // NOT 'ended'
    expect((await res.json()).degraded).toBe(true)
  })
  it('recheck finding 2: a run lookup `{ error }` (a resolved Supabase failure, not a thrown rejection) is a processing failure — distinct from "no row found" — and is never confused with a foreign custom_id', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{ custom_id: 'run-1', result: { type: 'succeeded', message: { content: [] } } }])
    runLookupError = 'connection reset'
    const res = await GET(req())
    expect(finalizeRun).not.toHaveBeenCalled()
    expect(batches[0].status).toBe('collecting') // NOT 'ended' — unlike the genuine foreign-id case below
    expect((await res.json()).degraded).toBe(true)
  })
  it('recheck finding 2: a canceled/expired run UPDATE `{ error }` is a processing failure, never silently dropped', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{ custom_id: 'run-1', result: { type: 'expired' } }])
    runUpdateError = 'connection reset'
    const res = await GET(req())
    expect(batches[0].status).toBe('collecting') // NOT 'ended'
    expect((await res.json()).degraded).toBe(true)
  })
  it('recheck finding 3: an `errored` result with a CONFIRMED non-billed error type finalizes with costUncertain=false (priced at zero)', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{ custom_id: 'run-1', result: { type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error', message: 'bad request' } } } }])
    await GET(req())
    expect(finalizeRun).toHaveBeenCalledWith('run-1', 'claude-sonnet-5', expect.objectContaining({ outcome: 'error', errorCode: 'batch_errored:invalid_request_error', costUncertain: false }), { skipAlerts: true })
    expect(batches[0].status).toBe('ended')
  })
  it('recheck finding 3: an `errored` result with an UNRECOGNISED error type keeps the reservation (costUncertain=true), never priced at zero without proof', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{ custom_id: 'run-1', result: { type: 'errored', error: { type: 'error', error: { type: 'internal_server_error', message: 'oops' } } } }])
    await GET(req())
    expect(finalizeRun).toHaveBeenCalledWith('run-1', 'claude-sonnet-5', expect.objectContaining({ outcome: 'error', errorCode: 'batch_errored:internal_server_error', costUncertain: true }), { skipAlerts: true })
    expect(batches[0].status).toBe('ended')
  })
  it('recheck finding 1: a stale ATTEMPTED preparing batch (create_attempted_at set) moves to unknown for reconciliation — never a silent skip', async () => {
    batches = []
    stalePreparingBatches = [{ id: 'p1', status: 'preparing', create_attempted_at: new Date(NOW - 15 * 60_000).toISOString() }]
    await GET(req())
    expect(stalePreparingBatches[0].status).toBe('unknown')
  })
  it('a stale preparing batch that NEVER attempted create is released outright (failed) — unlike the attempted case above', async () => {
    batches = []
    stalePreparingBatches = [{ id: 'p2', status: 'preparing', create_attempted_at: null }]
    await GET(req())
    expect(stalePreparingBatches[0].status).toBe('failed')
  })
  it('Codex recheck 2 finding 1: ai_grammar_fail_batch RPC failing for a never-attempted preparing batch ⇒ left "preparing" (never a partial release), reported degraded', async () => {
    batches = []
    stalePreparingBatches = [{ id: 'p3', status: 'preparing', create_attempted_at: null }]
    failBatchRpcError = true
    const res = await GET(req())
    const body = await res.json()
    expect(stalePreparingBatches[0].status).toBe('preparing')
    expect(body.degraded).toBe(true)
    expect(body.degraded_detail).toMatch(/ai_grammar_fail_batch/i)
  })
  describe('B15 review fixes', () => {
    const okResult = (id: string) => ({ custom_id: id, result: { type: 'succeeded', message: { stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify({ who_text: null, what_text: { text: 'Seen.', categories: ['clarity'] }, where_text: null, why_text: null, how_text: null, actions_taken: null }) }] } } })

    it.each(['refusal', 'canceled_before_started', 'some_future_type'])('an unrecognised result.type "%s" is a processing failure — never silently dropped, batch NOT ended', async (type) => {
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      batchesResults.mockResolvedValue([{ custom_id: 'run-1', result: { type } }])
      const res = await GET(req())
      expect(finalizeRun).not.toHaveBeenCalled()
      expect(batches[0].status).toBe('collecting')
      expect((await res.json()).degraded).toBe(true)
    })
    it('a custom_id the provider never returned ⇒ leftover pending runs are released atomically and the batch ends with 0 pending', async () => {
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      batchesResults.mockResolvedValue([okResult('run-1')]) // run-2 never comes back
      pendingLeft = 1
      const res = await GET(req())
      expect(endBatchCalls).toEqual([{ p_batch_id: 'b1', p_error_code: 'batch_result_missing' }])
      expect(batches[0].status).toBe('ended')
      expect((await res.json()).degraded).toBeUndefined()
    })
    it('no leftover pending runs ⇒ the plain ended write, no end-batch RPC', async () => {
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      batchesResults.mockResolvedValue([okResult('run-1')])
      await GET(req())
      expect(endBatchCalls).toHaveLength(0)
      expect(batches[0].status).toBe('ended')
    })
    it('the pending head-count `.error` ⇒ batch NOT ended (left collecting for retry), degraded', async () => {
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      batchesResults.mockResolvedValue([okResult('run-1')])
      headCountError = 'connection reset'
      const res = await GET(req())
      expect(batches[0].status).toBe('collecting')
      expect((await res.json()).degraded).toBe(true)
    })
    it('the end-batch RPC failing ⇒ batch NOT ended, degraded', async () => {
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      batchesResults.mockResolvedValue([okResult('run-1')])
      pendingLeft = 1
      endBatchRpcError = 'boom'
      const res = await GET(req())
      expect(batches[0].status).toBe('collecting')
      expect((await res.json()).degraded).toBe(true)
    })
    it('finalizes with skipAlerts and evaluates budget alerts ONCE per pass, not once per run', async () => {
      runs = [{ id: 'run-1', kind: 'uir', model: 'claude-sonnet-5', sent_texts: { what_text: 'nakita' }, report_id: 'r1' }]
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      batchesResults.mockResolvedValue([okResult('run-1'), okResult('run-1'), okResult('run-1')])
      await GET(req())
      expect(finalizeRun).toHaveBeenCalledTimes(3)
      for (const call of finalizeRun.mock.calls) expect(call[3]).toEqual({ skipAlerts: true })
      expect(evaluateBudgetAlerts).toHaveBeenCalledTimes(1)
    })
    it('alerts are still evaluated once when a result fails to process (partial failure path)', async () => {
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      batchesResults.mockResolvedValue([okResult('run-1')])
      finalizeRun.mockRejectedValueOnce(new Error('boom'))
      await GET(req())
      expect(evaluateBudgetAlerts).toHaveBeenCalledTimes(1)
    })
    it.each([
      ['the submitted/collecting read', () => { toProcessError = 'read boom' }, /read boom|submitted\/collecting/],
      ['the stale-preparing read', () => { stalePreparingError = 'read boom' }, /stale-preparing/],
      ['the unknown-batch read', () => { unknownReadError = 'read boom' }, /unknown-batch/],
    ])('%s returning an `.error` is degraded, never "nothing to do"', async (_n, inject, detail) => {
      inject()
      const res = await GET(req())
      const body = await res.json()
      expect(body.degraded).toBe(true)
      expect(body.degraded_detail).toMatch(detail)
    })
  })
  it('a foreign custom_id (not ours) is ignored, never finalised', async () => {
    runs = []
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{ custom_id: 'not-mine', result: { type: 'succeeded', message: { content: [] } } }])
    await GET(req())
    expect(finalizeRun).not.toHaveBeenCalled()
    expect(batches[0].status).toBe('ended') // nothing failed — an ignored foreign id is not a processing failure
  })
  it('retrieve throws ⇒ a lookup failure, batch stays submitted (kept, not released)', async () => {
    batchesRetrieve.mockRejectedValue(new Error('404'))
    await GET(req())
    expect(batches[0].status).toBe('submitted')
    expect(batches[0].lookup_failures).toBe(1)
  })
  it('lease already held ⇒ skips entirely', async () => {
    leaseRow = { owner: 'someone-else' }
    const res = await GET(req())
    expect((await res.json()).skipped).toBe(true)
    expect(batchesRetrieve).not.toHaveBeenCalled()
  })
  it('always calls evaluateBudgetAlerts once at the end', async () => {
    await GET(req())
    expect(evaluateBudgetAlerts).toHaveBeenCalledTimes(1)
  })

  it('NOT CONFIGURED: no key ⇒ skipped, no lease, no SDK construction, nothing retrieved or finalised, no alert pass', async () => {
    grammarConfigured.mockReturnValue(false)
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ skipped: true, reason: 'not configured' })
    expect(acquireOrFilter).toBeNull()
    expect(sdkConstructed).not.toHaveBeenCalled()
    expect(batchesRetrieve).not.toHaveBeenCalled()
    expect(finalizeRun).not.toHaveBeenCalled()
    expect(evaluateBudgetAlerts).not.toHaveBeenCalled()
  })
  it('LEASE PREDICATE: acquire filters exactly (owner is null or expires_at < now) — the predicate races 5/5b prove', async () => {
    await GET(req())
    expect(acquireOrFilter).toMatch(/^owner\.is\.null,expires_at\.lt\.\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })
  it('LEASE RELEASE is owner-scoped and actually releases', async () => {
    await GET(req())
    expect(typeof releaseOwnerArg).toBe('string')
    expect(leaseRow.owner).toBeNull()
  })
  it('a lease ACQUIRE error is a failed run, never mistaken for "lease held", and does no work', async () => {
    leaseAcquireError = 'boom'
    const res = await GET(req())
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(batchesRetrieve).not.toHaveBeenCalled()
  })
  it('a lease RELEASE error is logged, not swallowed, and does not fail the completed run', async () => {
    leaseReleaseError = 'release boom'
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('lease release failed'), expect.objectContaining({ error: expect.objectContaining({ message: 'release boom' }) }))
    errSpy.mockRestore()
  })
  it('Step 6 mutation 1: an expired result is recorded with cost 0 only while the run is still pending — the update is guarded on outcome=pending', async () => {
    batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
    batchesResults.mockResolvedValue([{ custom_id: 'run-1', result: { type: 'expired' } }])
    runs = [{ ...runs[0], outcome: 'pending' }]
    await GET(req())
    expect(runs[0]).toMatchObject({ outcome: 'error', error_code: 'expired', cost_usd: 0 })
    // A SECOND collect over the same (now finalised) run must not re-touch it. The mock's
    // guarded update only applies when the route sends .eq('outcome','pending') and the row is pending.
    runs[0].cost_usd = 7 // simulate a later true measured cost on the already-finalised row
    batches = [{ id: 'b1', anthropic_batch_id: 'msgbatch_1', status: 'submitted', claimed_at: null, lookup_failures: 0, created_at: new Date(NOW).toISOString() }]
    await GET(req())
    expect(runs[0].cost_usd).toBe(7)
  })

  describe('P1-6: unknown-batch reconciliation', () => {
    beforeEach(() => {
      batches = [] // nothing in the submitted/collecting pass for these tests
      unknownBatches = [{ id: 'u1', request_count: 2, first_custom_id: 'run-1', status: 'unknown', created_at: new Date(NOW - 10 * 60_000).toISOString() }]
    })
    it('adopts a candidate matched on time window + request_count + a VERIFIED first_custom_id ⇒ status submitted, never straight to ended', async () => {
      batchesList.mockReturnValue(asyncIterableOf([
        { id: 'msgbatch_real', created_at: new Date(NOW - 8 * 60_000).toISOString(), request_counts: { succeeded: 2 }, processing_status: 'ended' },
      ]))
      batchesResults.mockResolvedValue([{ custom_id: 'run-1' }, { custom_id: 'run-2' }])
      await GET(req())
      expect(unknownBatches[0]).toMatchObject({ status: 'submitted', anthropic_batch_id: 'msgbatch_real' })
    })
    it('a same-sized candidate OUTSIDE the time window is never adopted', async () => {
      batchesList.mockReturnValue(asyncIterableOf([
        { id: 'msgbatch_unrelated', created_at: new Date(NOW - 5 * 60 * 60_000).toISOString(), request_counts: { succeeded: 2 }, processing_status: 'ended' },
      ]))
      await GET(req())
      expect(unknownBatches[0].status).toBe('unknown')
      expect(batchesResults).not.toHaveBeenCalled() // never even verified — excluded before that step
    })
    it('a same-sized candidate INSIDE the window whose results do NOT contain first_custom_id is never adopted', async () => {
      batchesList.mockReturnValue(asyncIterableOf([
        { id: 'msgbatch_wrong', created_at: new Date(NOW - 8 * 60_000).toISOString(), request_counts: { succeeded: 2 }, processing_status: 'ended' },
      ]))
      batchesResults.mockResolvedValue([{ custom_id: 'someone-elses-run' }, { custom_id: 'also-not-ours' }])
      await GET(req())
      expect(unknownBatches[0].status).toBe('unknown')
    })
    it('unresolved past UNKNOWN_SURFACE_HOURS ⇒ the payload is degraded:true with a human-readable reason', async () => {
      unknownBatches = [{ id: 'u1', request_count: 2, first_custom_id: 'run-1', status: 'unknown', created_at: new Date(NOW - 49 * 60 * 60_000).toISOString() }]
      batchesList.mockReturnValue(asyncIterableOf([]))
      const res = await GET(req())
      const body = await res.json()
      expect(body.degraded).toBe(true)
      expect(body.degraded_detail).toMatch(/unknown batch/i)
    })
    it('unresolved but still under 48h ⇒ NOT degraded (given time to resolve on its own)', async () => {
      batchesList.mockReturnValue(asyncIterableOf([]))
      const res = await GET(req())
      const body = await res.json()
      expect(body.degraded).toBeUndefined()
    })
  })

  describe('key pool (ANTHROPIC_API_KEY_2, plan Task 17)', () => {
    const ONE = 'sk-ant-test-main'
    const TWO = 'sk-ant-test-two'
    const keysFor = (op: string) => sdkCalls.filter((c) => c.op === op).map((c) => c.apiKey)
    const errored = [{ custom_id: 'run-1', result: { type: 'errored', error: { error: { type: 'invalid_request_error' } } } }]
    beforeEach(() => {
      vi.stubEnv('ANTHROPIC_API_KEY_2', TWO)
      batchesResults.mockResolvedValue(errored)
    })
    afterEach(() => { vi.stubEnv('ANTHROPIC_API_KEY_2', '') })
    it('a batch created on slot 2 is retrieved and its results read with the slot 2 key, and its runs record "uir"', async () => {
      batches = [{ ...batches[0], key_slot: 2 }]
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([TWO])
      expect(keysFor('results')).toEqual([TWO])
      expect((finalizeRun.mock.calls[0]?.[2] as { apiKey?: string } | undefined)?.apiKey).toBe('uir')
    })
    it('a batch created on slot 1 is collected with the slot 1 key', async () => {
      batches = [{ ...batches[0], key_slot: 1 }]
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([ONE])
      expect(keysFor('results')).toEqual([ONE])
    })
    it('a 404 on the own slot of the batch is retried on the other slot', async () => {
      batches = [{ ...batches[0], key_slot: 2 }]
      batchesRetrieve.mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 })).mockResolvedValueOnce({ processing_status: 'ended' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([TWO, ONE])
      expect(keysFor('results')).toEqual([ONE])
    })
  })

  describe('per-kind API key (ANTHROPIC_API_KEY_UIR)', () => {
    const MAIN = 'sk-ant-test-main'
    const UIR = 'sk-ant-test-uir'
    const notFound = () => Object.assign(new Error('not found'), { status: 404 })
    const forbidden = () => Object.assign(new Error('permission_error'), { status: 403 })
    const setKind = (kind: string) => { runs = [{ ...runs[0], kind }] }
    const keysFor = (op: string) => sdkCalls.filter((c) => c.op === op).map((c) => c.apiKey)
    beforeEach(() => {
      vi.stubEnv('ANTHROPIC_API_KEY_UIR', UIR)
      batchesResults.mockResolvedValue([])
    })

    it('a UIR batch is retrieved and its results read with the UIR key', async () => {
      setKind('uir')
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([UIR])
      expect(keysFor('results')).toEqual([UIR])
    })
    it('a CI batch is retrieved and its results read with the main key even when a UIR key is set', async () => {
      setKind('ci')
      batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([MAIN])
      expect(keysFor('results')).toEqual([MAIN])
    })
    it("UIR key unset or blank ⇒ a UIR batch uses the main key (today's behaviour), and a 404 is NOT retried", async () => {
      vi.stubEnv('ANTHROPIC_API_KEY_UIR', ' ')
      setKind('uir')
      batchesRetrieve.mockRejectedValue(notFound())
      await GET(req())
      expect(keysFor('retrieve')).toEqual([MAIN])
      expect(batches[0]).toMatchObject({ status: 'submitted', lookup_failures: 1 })
    })
    it('TRANSITION: a UIR batch 404 on the UIR key (created before the key change) is retried on the main key, and results use whichever found it', async () => {
      setKind('uir')
      batchesRetrieve.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({ processing_status: 'ended' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([UIR, MAIN])
      expect(keysFor('results')).toEqual([MAIN])
      expect(batches[0].status).toBe('ended')
    })
    it('TRANSITION: a CI batch 404 on the main key is retried on the UIR key', async () => {
      setKind('ci')
      batchesRetrieve.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({ processing_status: 'ended' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([MAIN, UIR])
      expect(keysFor('results')).toEqual([UIR])
    })
    describe('api_key recorded on each run (ai_grammar_runs.api_key)', () => {
      const errored = [{ custom_id: 'run-1', result: { type: 'errored', error: { error: { type: 'invalid_request_error' } } } }]
      const recordedKey = () => (finalizeRun.mock.calls[0]?.[2] as { apiKey?: string } | undefined)?.apiKey
      it('a UIR batch found with the UIR key ⇒ "uir"', async () => {
        setKind('uir')
        batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
        batchesResults.mockResolvedValue(errored)
        await GET(req())
        expect(recordedKey()).toBe('uir')
      })
      it('a CI batch ⇒ "main" even when a UIR key is set', async () => {
        setKind('ci')
        batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
        batchesResults.mockResolvedValue(errored)
        await GET(req())
        expect(recordedKey()).toBe('main')
      })
      it('UIR key unset ⇒ a UIR batch is billed to "main"', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY_UIR', ' ')
        setKind('uir')
        batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
        batchesResults.mockResolvedValue(errored)
        await GET(req())
        expect(recordedKey()).toBe('main')
      })
      it('TRANSITION: a UIR batch only found by the main key (404 on UIR first) ⇒ "main", the key that succeeded', async () => {
        setKind('uir')
        batchesRetrieve.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({ processing_status: 'ended' })
        batchesResults.mockResolvedValue(errored)
        await GET(req())
        expect(recordedKey()).toBe('main')
      })
      it('TRANSITION: a CI batch only found by the UIR key (403 on main first) ⇒ "uir"', async () => {
        setKind('ci')
        batchesRetrieve.mockRejectedValueOnce(forbidden()).mockResolvedValueOnce({ processing_status: 'ended' })
        batchesResults.mockResolvedValue(errored)
        await GET(req())
        expect(recordedKey()).toBe('uir')
      })
      // R4-B2: runs the provider never returned are ended as missing - they must carry the key that FOUND the batch.
      describe('runs ended as missing (ai_grammar_end_batch)', () => {
        const twoRuns = (kind: string) => { runs = [{ id: 'run-1', kind, outcome: 'pending' }, { id: 'run-2', kind, outcome: 'pending' }] }
        it('the still-pending rows get the key BEFORE the end-batch RPC (UIR batch found on the UIR key)', async () => {
          vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
          twoRuns('uir')
          batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
          batchesResults.mockResolvedValue([])
          pendingLeft = 2
          await GET(req())
          expect(endBatchCalls).toHaveLength(1)
          expect(runKeysAtEnd).toEqual([['run-1', 'uir'], ['run-2', 'uir']])
        })
        it('TRANSITION: a UIR batch only found by the main key (UIR key unset on the 404 path) records "main"', async () => {
          twoRuns('uir')
          batchesRetrieve.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({ processing_status: 'ended' })
          batchesResults.mockResolvedValue([])
          pendingLeft = 2
          await GET(req())
          expect(runKeysAtEnd).toEqual([['run-1', 'main'], ['run-2', 'main']])
        })
        it('a CI batch records "main"', async () => {
          twoRuns('ci')
          batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
          batchesResults.mockResolvedValue([])
          pendingLeft = 2
          await GET(req())
          expect(runKeysAtEnd).toEqual([['run-1', 'main'], ['run-2', 'main']])
        })
        it('a failed key write ⇒ the end-batch RPC is NOT called, the batch stays collecting and the run is degraded', async () => {
          twoRuns('uir')
          batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
          batchesResults.mockResolvedValue([])
          pendingLeft = 2
          batchKeyWriteError = 'column "api_key" does not exist'
          const res = await GET(req())
          expect(endBatchCalls).toHaveLength(0)
          expect(batches[0].status).toBe('collecting')
          expect((await res.json()).degraded).toBe(true)
        })
        it('no leftover pending ⇒ no key write at all', async () => {
          twoRuns('uir')
          batchesRetrieve.mockResolvedValue({ processing_status: 'ended' })
          batchesResults.mockResolvedValue([])
          pendingLeft = 0
          await GET(req())
          expect(runKeysAtEnd).toEqual([])
          expect(runs.every((r: any) => r.api_key === undefined)).toBe(true)
        })
      })
      it('an expired run (direct update, no finalizeRun) also records the key', async () => {
        setKind('uir')
        batchesRetrieve.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({ processing_status: 'ended' })
        batchesResults.mockResolvedValue([{ custom_id: 'run-1', result: { type: 'expired' } }])
        await GET(req())
        expect(runs[0]).toMatchObject({ outcome: 'error', error_code: 'expired', api_key: 'main' })
      })
    })
    it('both accounts 404 ⇒ the existing lookup-failure path (kept, counted, never released)', async () => {
      setKind('uir')
      batchesRetrieve.mockRejectedValue(notFound())
      await GET(req())
      expect(keysFor('retrieve')).toEqual([UIR, MAIN])
      expect(batchesResults).not.toHaveBeenCalled()
      expect(batches[0]).toMatchObject({ status: 'submitted', lookup_failures: 1 })
      expect(finalizeRun).not.toHaveBeenCalled()
    })
    it('TRANSITION: a 403 (permission_error) from the other account is retried like a 404, and results use whichever found it', async () => {
      setKind('uir')
      batchesRetrieve.mockRejectedValueOnce(forbidden()).mockResolvedValueOnce({ processing_status: 'ended' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([UIR, MAIN])
      expect(keysFor('results')).toEqual([MAIN])
      expect(batches[0].status).toBe('ended')
    })
    it('both accounts 403 ⇒ the existing lookup-failure path (kept, counted, never released)', async () => {
      setKind('uir')
      batchesRetrieve.mockRejectedValue(forbidden())
      await GET(req())
      expect(keysFor('retrieve')).toEqual([UIR, MAIN])
      expect(batchesResults).not.toHaveBeenCalled()
      expect(batches[0]).toMatchObject({ status: 'submitted', lookup_failures: 1 })
      expect(finalizeRun).not.toHaveBeenCalled()
    })
    it('a 403 is NOT retried when there is no distinct other account', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY_UIR', ' ')
      setKind('uir')
      batchesRetrieve.mockRejectedValue(forbidden())
      await GET(req())
      expect(keysFor('retrieve')).toEqual([MAIN])
      expect(batches[0]).toMatchObject({ status: 'submitted', lookup_failures: 1 })
    })
    it.each([401, 500])('a %i failure is NOT retried on the other account', async (status) => {
      setKind('uir')
      batchesRetrieve.mockRejectedValue(Object.assign(new Error('x'), { status }))
      await GET(req())
      expect(keysFor('retrieve')).toEqual([UIR])
      expect(batches[0]).toMatchObject({ status: 'submitted', lookup_failures: 1 })
    })
    it('a non-404 failure is NOT retried on the other account', async () => {
      setKind('uir')
      batchesRetrieve.mockRejectedValue(Object.assign(new Error('server'), { status: 500 }))
      await GET(req())
      expect(keysFor('retrieve')).toEqual([UIR])
      expect(batches[0]).toMatchObject({ status: 'submitted', lookup_failures: 1 })
    })
    it('no run found for the batch ⇒ main key first, 404 still falls back', async () => {
      runs = []
      batchesRetrieve.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({ processing_status: 'in_progress' })
      await GET(req())
      expect(keysFor('retrieve')).toEqual([MAIN, UIR])
    })
    it('unknown-batch reconciliation lists BOTH accounts and verifies a candidate with the client that listed it', async () => {
      batches = []
      unknownBatches = [{ id: 'u1', request_count: 2, first_custom_id: 'run-1', status: 'unknown', created_at: new Date(NOW - 10 * 60_000).toISOString() }]
      batchesList
        .mockReturnValueOnce(asyncIterableOf([])) // main account: nothing
        .mockReturnValueOnce(asyncIterableOf([
          { id: 'msgbatch_uir', created_at: new Date(NOW - 8 * 60_000).toISOString(), request_counts: { succeeded: 2 }, processing_status: 'ended' },
        ]))
      batchesResults.mockResolvedValue([{ custom_id: 'run-1' }, { custom_id: 'run-2' }])
      await GET(req())
      expect(keysFor('list')).toEqual([MAIN, UIR])
      expect(keysFor('results')).toEqual([UIR])
      expect(unknownBatches[0]).toMatchObject({ status: 'submitted', anthropic_batch_id: 'msgbatch_uir' })
    })
  })
})
