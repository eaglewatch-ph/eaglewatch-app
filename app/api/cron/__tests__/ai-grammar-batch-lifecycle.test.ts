// app/api/cron/__tests__/ai-grammar-batch-lifecycle.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const assertCronAuth = vi.hoisted(() => vi.fn(() => null))
const batchesCreate = vi.hoisted(() => vi.fn())
const batchesList = vi.hoisted(() => vi.fn())
const batchesResults = vi.hoisted(() => vi.fn())
const reserveRuns = vi.hoisted(() => vi.fn())
const getGrammarModes = vi.hoisted(() => vi.fn())
const evaluateBudgetAlerts = vi.hoisted(() => vi.fn())
const grammarConfigured = vi.hoisted(() => vi.fn(() => true))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let leases: Record<string, { owner: string | null; expires_at: string | null }> = {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let batches: Record<string, any>[] = []
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let runs: Record<string, any>[] = []

function asyncIterableOf(items: unknown[]) {
  return { [Symbol.asyncIterator]: async function* () { for (const it of items) yield it } }
}

vi.mock('@/lib/cron/auth', () => ({ assertCronAuth }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes, grammarConfigured }))
vi.mock('@/lib/ai-grammar/budget', () => ({ reserveRuns, evaluateBudgetAlerts }))
vi.mock('@/lib/ai-grammar/store', () => ({ finalizeRun: vi.fn(), insertChecks: vi.fn() }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class { messages = { batches: { create: batchesCreate, list: batchesList, results: batchesResults, retrieve: vi.fn() } } },
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    from: (table: string) => {
      if (table === 'ai_grammar_job_leases') {
        return {
          update: (patch: Record<string, unknown>) => ({
            eq: (_c: string, job: string) => ({
              or: () => ({
                select: () => ({
                  maybeSingle: async () => {
                    const lease = leases[job] ?? (leases[job] = { owner: null, expires_at: null })
                    if (lease.owner) return { data: null, error: null }
                    Object.assign(lease, patch)
                    return { data: { job }, error: null }
                  },
                }),
              }),
              eq: (_c2: string, ownerVal: string) => ({
                then: (resolve: (r: unknown) => void) => {
                  const lease = leases[job]
                  if (lease && lease.owner === ownerVal) lease.owner = null
                  resolve({ error: null })
                },
              }),
            }),
          }),
          select: () => ({
            eq: (_c: string, job: string) => ({
              eq: (_c2: string, ownerVal: string) => ({
                maybeSingle: async () => ({ data: leases[job]?.owner === ownerVal ? { owner: ownerVal } : null, error: null }),
              }),
            }),
          }),
        }
      }
      if (table === 'ai_grammar_batches') {
        return {
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                const r = { id: `batch-${batches.length + 1}`, created_at: new Date().toISOString(), ...row }
                batches.push(r)
                return { data: r, error: null }
              },
            }),
          }),
          select: () => ({
            in: async () => ({ data: batches.filter((b) => ['submitted', 'collecting'].includes(b.status as string)), error: null }),
            eq: (col: string, v: unknown) => {
              if (col === 'status' && v === 'unknown') return { then: (resolve: (r: unknown) => void) => resolve({ data: batches.filter((b) => b.status === 'unknown'), error: null }) }
              return { lt: async () => ({ data: [], error: null }), then: (resolve: (r: unknown) => void) => resolve({ data: [], error: null }) }
            },
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: (_col: string, v: unknown) => ({
              or: () => ({ select: () => ({ maybeSingle: async () => { const r = batches.find((b) => b.id === v); if (r) Object.assign(r, patch); return { data: r ? { id: v } : null, error: null } } }) }),
              eq: (col2: string, v2: unknown) => ({
                select: () => ({
                  maybeSingle: async () => {
                    const r = batches.find((b) => b.id === v)
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    if (!r || (r as any)[col2] !== v2) return { data: null, error: null }
                    Object.assign(r, patch)
                    return { data: { id: v }, error: null }
                  },
                }),
              }),
              then: (resolve: (r: unknown) => void) => { const r = batches.find((b) => b.id === v); if (r) Object.assign(r, patch); resolve({ error: null }) },
            }),
          }),
        }
      }
      if (table === 'ai_grammar_runs') {
        return { select: () => ({ eq: () => ({ eq: async () => ({ data: runs, error: null }) }) }) }
      }
      return {}
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rpc: async (fn: string) => (fn === 'ai_grammar_batch_candidates' ? { data: [{ report_id: 'r1', fields: { what_text: 'nakita' } }], error: null } : { data: [], error: null }),
  }),
}))

import { GET as submitGET } from '../ai-grammar-batch-submit/route'
import { GET as collectGET } from '../ai-grammar-batch-collect/route'

beforeEach(() => {
  vi.clearAllMocks()
  leases = {}
  batches = []
  runs = []
  getGrammarModes.mockResolvedValue({ ci_review: 'on', uir_review: 'off' })
  reserveRuns.mockImplementation(async () => {
    const run = { id: `run-${runs.length + 1}`, sent_texts: { what_text: 'nakita' } }
    runs.push(run)
    return { status: 'reserved', runIds: [run.id] }
  })
})

it('recheck finding 1: submission → lost response → reconciliation → adoption, all through the real submit and collect route handlers (never a pre-built unknown fixture)', async () => {
  // 1. SUBMIT: the provider call fails with a network error AFTER it may
  //    already have accepted the batch (contract-v2 #1's "uncertain" case —
  //    the reservation must be KEPT, not released).
  batchesCreate.mockRejectedValueOnce(new Error('ECONNRESET'))
  const submitRes = await submitGET(new Request('http://localhost/api/cron/ai-grammar-batch-submit'))
  const submitBody = await submitRes.json()
  expect(submitBody.unknownBatches).toBe(1)
  expect(batches).toHaveLength(1)
  const batchRow = batches[0]
  expect(batchRow.status).toBe('unknown')
  // The durable pre-create write (recheck finding 1) left behind a REAL
  // identity — produced by the route, never hand-constructed — for
  // reconciliation to match on.
  expect(batchRow.request_count).toBe(1)
  expect(batchRow.first_custom_id).toBe(runs[0].id)

  // 2. COLLECT (a later invocation): batches.list turns up a real Anthropic
  //    batch matching this row's time window + request_count, VERIFIED by
  //    first_custom_id actually appearing in its own results — never
  //    adopted on count alone.
  batchesList.mockReturnValue(asyncIterableOf([
    { id: 'msgbatch_real', created_at: new Date().toISOString(), request_counts: { succeeded: 1 }, processing_status: 'ended' },
  ]))
  batchesResults.mockResolvedValue([{ custom_id: batchRow.first_custom_id }])
  await collectGET(new Request('http://localhost/api/cron/ai-grammar-batch-collect'))

  expect(batchRow.status).toBe('submitted') // adopted — NOT straight to 'ended' (Task B15 Step 4)
  expect(batchRow.anthropic_batch_id).toBe('msgbatch_real')
})
