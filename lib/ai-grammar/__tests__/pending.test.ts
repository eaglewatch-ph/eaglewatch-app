// classifyPendingRows: per-report pending counts + pending field names, chunked by ROWS so no single
// ai_grammar_field_state call can exceed PostgREST's 1,000-row cap (supabase/config.toml max_rows).
// Uses the REAL store.fetchFieldFacts and review classifier; only the admin client's rpc is stubbed.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { textHash } from '../hash'

type Item = { report_id: string; field: string; hash: string }
type Rpc = (fn: string, args: { p_kind: string; p_items: Item[] }) => Promise<{ data: unknown[] | null; error: { message: string } | null }>
const rpc = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: (...a: unknown[]) => (rpc as unknown as (...x: unknown[]) => unknown)(...a) }) }))

const gate = vi.hoisted(() => ({
  hint: vi.fn(),
  access: vi.fn(),
  client: { current: null as unknown },
}))
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: (...a: unknown[]) => gate.hint(...a) }))
vi.mock('@/lib/auth', () => ({
  requireSaOrAdmin: () => gate.access(),
  // the real rule (lib/auth.ts assertSaUirAccess), kept literal so a scope drop is a real drop
  assertSaUirAccess: (a: { isAdmin?: boolean; storeIds: string[]; detachmentIds: string[] }, s?: string | null, d?: string | null) =>
    !!a.isAdmin || (!!s && a.storeIds.includes(s)) || (!!d && a.detachmentIds.includes(d)),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => gate.client.current }))

import { classifyPendingRows, CLASSIFY_ROW_CHUNK, listUirAiPendingIds, AI_PENDING_READ_CONCURRENCY } from '../pending'

const TEXT = 'guard seen sleep at the post'
const SUGGESTED = 'The guard was seen sleeping at the post.'
const CHECK = 'c7000000-0000-4000-8000-000000000001'
const row = (id: string, fields: Record<string, string | null>) => ({ id, ...fields })
const pendingRow = (it: Item) => ({
  report_id: it.report_id, field: it.field, check_id: CHECK, source_hash: it.hash, original_text: TEXT, suggested_text: SUGGESTED,
  drift_flags: [], categories: ['grammar'], rejected: false, latest_source: null, latest_hash: null, writer_kept: false,
})
/** A stub that behaves like PostgREST: every requested item has a pending suggestion, but the TABLE is cut at 1,000 rows. */
const truncatingRpc: Rpc = async (_fn, args) => ({ data: args.p_items.map(pendingRow).slice(0, 1000), error: null })

beforeEach(() => { vi.clearAllMocks() })

describe('classifyPendingRows', () => {
  // MUTATION: count `applied` (clean/accepted) states too -> red (row B would appear with a count).
  it('counts and names only the PENDING fields; rows with nothing pending are absent', async () => {
    rpc.mockImplementation((async (_fn, args) => ({
      data: args.p_items.map((it) => it.report_id === 'B'
        // B's what_text was already accepted: latest history is an ai_approved write of exactly this text.
        ? { ...pendingRow(it), check_id: null, latest_source: 'ai_approved', latest_hash: it.hash }
        : pendingRow(it)),
      error: null,
    })) as Rpc)
    const rows = [
      row('A', { what_text: TEXT, actions_taken: TEXT, who_text: 'x' }),   // who_text is too short to check
      row('B', { what_text: TEXT }),
    ]
    const out = await classifyPendingRows('uir', rows)
    expect(out.counts).toEqual({ A: 2 })
    expect(out.fields).toEqual({ A: ['what_text', 'actions_taken'] })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('an empty list makes no call', async () => {
    expect(await classifyPendingRows('ci', [])).toEqual({ counts: {}, fields: {} })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('50 rows (what getGrammarPendingCounts passes at most) take exactly one call', async () => {
    rpc.mockImplementation(truncatingRpc)
    const rows = Array.from({ length: 50 }, (_, i) => row(`r${i}`, { what_text: TEXT }))
    const out = await classifyPendingRows('uir', rows)
    expect(Object.keys(out.counts)).toHaveLength(50)
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  // MUTATION: set the chunk to 200 rows (or remove chunking) -> (i) red: rows past the 1,000th fact read as unchecked.
  it('200 UIR rows x 6 fields (1,200 requests) keep every row: chunks stay under the 1,000-row cap', async () => {
    rpc.mockImplementation(truncatingRpc)
    const six = { who_text: TEXT, what_text: TEXT, where_text: TEXT, why_text: TEXT, how_text: TEXT, actions_taken: TEXT }
    const rows = Array.from({ length: 200 }, (_, i) => row(`r${String(i).padStart(3, '0')}`, six))
    const out = await classifyPendingRows('uir', rows)
    // (i) nothing lost to needs_check
    expect(Object.keys(out.counts)).toHaveLength(200)
    expect(Object.values(out.counts).every((n) => n === 6)).toBe(true)
    expect(Object.values(out.fields).every((f) => f.length === 6)).toBe(true)
    // (ii) every call stays within ~450 field requests
    const sizes = rpc.mock.calls.map((c) => (c[1] as { p_items: Item[] }).p_items.length)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(450)
    // (iii) 200 / 50 = 4 calls
    expect(CLASSIFY_ROW_CHUNK).toBe(50)
    expect(rpc).toHaveBeenCalledTimes(4)
  })

  it('a chunk whose rpc errors rejects the whole call (never a partial map)', async () => {
    let n = 0
    rpc.mockImplementation((async (_fn, args) => (++n === 2
      ? { data: null, error: { message: 'boom' } }
      : { data: args.p_items.map(pendingRow), error: null })) as Rpc)
    const rows = Array.from({ length: 120 }, (_, i) => row(`r${i}`, { what_text: TEXT }))
    await expect(classifyPendingRows('uir', rows)).rejects.toThrow(/ai_grammar_field_state failed/)
  })

  it('hashes the text the same way the reader does (a stored check for other text stays unchecked)', async () => {
    rpc.mockImplementation((async (_fn, args) => ({
      data: args.p_items.map((it) => ({ ...pendingRow(it), source_hash: textHash('older text of the field') })),
      error: null,
    })) as Rpc)
    const out = await classifyPendingRows('uir', [row('A', { what_text: TEXT })])
    expect(out.counts).toEqual({})
  })
})

// ---------------------------------------------------------------------------
// listUirAiPendingIds — REAL fetchAllRows / chunkIds / classifyPendingRows / classifyForReport / fetchFieldFacts;
// only the transports are stubbed: the admin client's rpc and the user client's guard_uirs builder.
// ---------------------------------------------------------------------------
describe('listUirAiPendingIds', () => {
  const uid = (n: number) => `a1000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const STORE = 'b2000000-0000-4000-8000-000000000001'
  const DET = 'b3000000-0000-4000-8000-000000000001'
  const OTHER_STORE = 'b2000000-0000-4000-8000-0000000000ff'
  const adminAccess = { isAdmin: true, storeIds: [] as string[], detachmentIds: [] as string[] }
  const saAccess = { isAdmin: false, storeIds: [STORE], detachmentIds: [DET] }
  const scope = { storeIds: [STORE], detachmentIds: [DET] }

  type Plan = {
    candidates: string[]
    /** report id -> how its what_text fact comes back from ai_grammar_field_state */
    facts: Record<string, 'pending' | 'keep_mine' | 'accepted' | 'rejected'>
    /** report id -> store_id (default: STORE) */
    storeOf?: Record<string, string>
    /** report id -> detachment_id (default: null) */
    detOf?: Record<string, string>
    /** a read chunk containing this id answers { data:null, error } */
    failChunkWith?: string
    delayMs?: number
  }
  const stats = { inFlight: 0, maxInFlight: 0, chunks: [] as string[][] }

  function install(plan: Plan) {
    stats.inFlight = 0; stats.maxInFlight = 0; stats.chunks = []
    const factRow = (it: Item, kind: Plan['facts'][string]) => {
      const base = pendingRow(it)
      if (kind === 'accepted') return { ...base, check_id: null, latest_source: 'ai_approved', latest_hash: it.hash }
      if (kind === 'rejected') return { ...base, rejected: true }
      if (kind === 'keep_mine') return { ...base, writer_kept: true }   // filing-stage check the writer kept
      return base
    }
    rpc.mockImplementation((async (fn: string, args: { p_items: Item[] }) => {
      if (fn === 'ai_grammar_uir_pending_candidates') return { data: plan.candidates, error: null }
      return {
        data: args.p_items.filter((it) => plan.facts[it.report_id]).map((it) => factRow(it, plan.facts[it.report_id])),
        error: null,
      }
    }) as unknown as Rpc)
    gate.client.current = {
      from: () => {
        let ids: string[] = []
        const b = {
          select: () => b, is: () => b, eq: () => b, order: () => b,
          in: (_c: string, v: string[]) => { ids = v; return b },
          range: async (from: number, to: number) => {
            stats.chunks.push(ids)
            stats.inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight)
            await new Promise((r) => setTimeout(r, plan.delayMs ?? 1))
            stats.inFlight--
            if (plan.failChunkWith && ids.includes(plan.failChunkWith)) return { data: null, error: { message: 'boom' }, status: 500 }
            const rows = ids.map((id) => ({
              id, store_id: plan.storeOf?.[id] ?? STORE, detachment_id: plan.detOf?.[id] ?? null, what_text: TEXT,
            }))
            return { data: rows.slice(from, to + 1), error: null, status: 200 }
          },
        }
        return b
      },
    }
  }

  beforeEach(() => {
    gate.hint.mockReset().mockResolvedValue(true)
    gate.access.mockReset().mockResolvedValue(saAccess)
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  // MUTATION: keep only the first PENDING_COUNT_MAX_IDS candidates (`candidateIds.slice(0, 50)`) -> red:
  // #70, #71, #101 are past the first page of 50 and vanish.
  it('(a) reads the WHOLE candidate set: matches beyond the first 50 and across chunks are found', async () => {
    const cands = Array.from({ length: 130 }, (_, i) => uid(i))
    install({ candidates: cands, facts: { [uid(70)]: 'pending', [uid(71)]: 'pending', [uid(101)]: 'pending' } })
    const out = await listUirAiPendingIds(scope)
    expect(out).toEqual({ ok: true, ids: [uid(70), uid(71), uid(101)] })
    // h12: no request carries more than 50 ids; 130 -> 3 chunks
    expect(stats.chunks.map((c) => c.length)).toEqual([50, 50, 30])
  })

  // Covered sites (READ only): a covering SA's covered-site UIRs with a waiting suggestion are listed too. The user-client read is
  // RLS-bound to the dates the window covers; the app check admits only the covered detachments it was told about.
  // MUTATION: drop the covered-detachment admit in step 3 (or ignore scope.coveredDetachmentIds) -> the covered row is gone, red.
  it('(b2) admits a covered-site UIR only through scope.coveredDetachmentIds', async () => {
    const COV = 'b3000000-0000-4000-8000-0000000000c0'
    const [OWN, COVERED, OTHER] = [uid(1), uid(2), uid(3)]
    install({
      candidates: [OWN, COVERED, OTHER],
      facts: { [OWN]: 'pending', [COVERED]: 'pending', [OTHER]: 'pending' },
      storeOf: { [COVERED]: OTHER_STORE, [OTHER]: OTHER_STORE },
      detOf: { [COVERED]: COV, [OTHER]: 'b3000000-0000-4000-8000-0000000000dd' },
    })
    expect(await listUirAiPendingIds({ ...scope, coveredDetachmentIds: [COV] })).toEqual({ ok: true, ids: [OWN, COVERED] })
    // a non-coverer (no covered ids) sees exactly what they saw before
    expect(await listUirAiPendingIds(scope)).toEqual({ ok: true, ids: [OWN] })
  })

  // MUTATION: return every read row (drop the `counts[id] > 0` filter) -> A / R / N come back, red.
  it('(b) filing-stage "Keep mine" counts; accepted and rejected suggestions do not; a review-stage pending does', async () => {
    const [K, A, R, P, N] = [uid(1), uid(2), uid(3), uid(4), uid(5)]
    install({ candidates: [K, A, R, P, N], facts: { [K]: 'keep_mine', [A]: 'accepted', [R]: 'rejected', [P]: 'pending' } })
    const out = await listUirAiPendingIds(scope)
    expect(out).toEqual({ ok: true, ids: [K, P] })
  })

  describe('(c) fails closed, never partial', () => {
    // MUTATION: read through selectInChunks (drops a failed chunk) -> returns the other chunks' ids, red.
    it('a failed read chunk (2 of 3) -> { ok:false }', async () => {
      const cands = Array.from({ length: 130 }, (_, i) => uid(i))
      install({
        candidates: cands, failChunkWith: uid(60),
        facts: Object.fromEntries(cands.map((c) => [c, 'pending' as const])),
      })
      expect(await listUirAiPendingIds(scope)).toEqual({ ok: false })
      // constant message + the Error object (h14), no free text
      expect(console.error).toHaveBeenCalledWith('[ai-grammar] pending id set failed', { error: expect.any(Error) })
    })

    // MUTATION: ignore the candidates RPC error (treat as []) -> { ok:true, ids:[] }, red.
    it('the candidates rpc erroring -> { ok:false }', async () => {
      install({ candidates: [], facts: {} })
      rpc.mockImplementation((async () => ({ data: null, error: { message: 'no such function' } })) as unknown as Rpc)
      expect(await listUirAiPendingIds(scope)).toEqual({ ok: false })
    })

    it('a malformed candidates payload -> { ok:false }', async () => {
      install({ candidates: ['not-a-uuid'], facts: {} })
      expect(await listUirAiPendingIds(scope)).toEqual({ ok: false })
    })

    it('a classifier / fact-read error -> { ok:false }', async () => {
      install({ candidates: [uid(1)], facts: { [uid(1)]: 'pending' } })
      rpc.mockImplementation((async (fn: string) => (fn === 'ai_grammar_uir_pending_candidates'
        ? { data: [uid(1)], error: null }
        : { data: null, error: { message: 'boom' } })) as unknown as Rpc)
      expect(await listUirAiPendingIds(scope)).toEqual({ ok: false })
    })

    it('an unexpected throw (e.g. the access lookup failing) -> { ok:false }', async () => {
      install({ candidates: [uid(1)], facts: {} })
      gate.access.mockRejectedValue(new Error('db down'))
      expect(await listUirAiPendingIds(scope)).toEqual({ ok: false })
    })
  })

  // MUTATION: drop the `assertSaUirAccess` filter -> the foreign-store row is returned, red.
  it('(d) SA scope: a pending row outside the viewer scope is dropped', async () => {
    const [mine, foreign] = [uid(1), uid(2)]
    install({
      candidates: [mine, foreign], facts: { [mine]: 'pending', [foreign]: 'pending' },
      storeOf: { [foreign]: OTHER_STORE },
    })
    expect(await listUirAiPendingIds(scope)).toEqual({ ok: true, ids: [mine] })
  })

  // MUTATION: skip the reviewHint gate -> the rpc is called for a denied viewer, red.
  it('self-gates: a denied hint -> { ok:false } with NO candidates call and no reads', async () => {
    install({ candidates: [uid(1)], facts: { [uid(1)]: 'pending' } })
    gate.hint.mockResolvedValue(false)
    expect(await listUirAiPendingIds(scope)).toEqual({ ok: false })
    expect(gate.hint).toHaveBeenCalledWith('uir_review')
    expect(rpc).not.toHaveBeenCalled()
    expect(stats.chunks).toEqual([])
  })

  it('a Forbidden denial from requireSaOrAdmin lists nothing and calls nothing', async () => {
    install({ candidates: [uid(1)], facts: { [uid(1)]: 'pending' } })
    gate.access.mockRejectedValue(new Error('Forbidden: not an SA'))
    expect(await listUirAiPendingIds(scope)).toEqual({ ok: true, ids: [] })
    expect(rpc).not.toHaveBeenCalled()
  })

  describe('scope arguments of the candidates rpc (nobody reaches the all-detachments branch)', () => {
    const candidateCall = () => rpc.mock.calls.find((c) => c[0] === 'ai_grammar_uir_pending_candidates')?.[1] as
      { p_all: boolean; p_store_ids: string[] | null; p_detachment_ids: string[] | null }

    // MUTATION: `p_all: true` always (or `p_all: !scope.storeIds.length`) -> these rows go red.
    it.each([
      ['an SA with a scope', saAccess, scope],
      ['an SA with an EMPTY scope', { ...saAccess, storeIds: [], detachmentIds: [] }, { storeIds: [], detachmentIds: [] }],
      ['an account whose isAdmin is missing', { storeIds: [STORE], detachmentIds: [DET] }, scope],
      ['an account whose isAdmin is the string "true"', { ...saAccess, isAdmin: 'true' }, scope],
    ])('%s: p_all is false and the arrays are the concrete scope', async (_n, access, sc) => {
      install({ candidates: [], facts: {} })
      gate.access.mockResolvedValue(access)
      await listUirAiPendingIds(sc)
      const args = candidateCall()
      expect(args.p_all).toBe(false)
      expect(args.p_store_ids).toEqual(sc.storeIds)
      expect(args.p_detachment_ids).toEqual(sc.detachmentIds)
    })

    // Issue #1643: an admin used to send p_all: true, so the AI filter classified the whole company for one client section.
    // MUTATION: `p_all: isAdmin` with empty arrays for an admin (the old shape) -> red.
    it('an admin on a client section sends THAT section\'s arrays with p_all false, never the company-wide branch', async () => {
      install({ candidates: [], facts: {} })
      gate.access.mockResolvedValue(adminAccess)
      const sectionScope = { storeIds: [STORE, OTHER_STORE], detachmentIds: [DET] }
      await listUirAiPendingIds(sectionScope)
      const args = candidateCall()
      expect(args.p_all).toBe(false)
      expect(args.p_store_ids).toEqual(sectionScope.storeIds)
      expect(args.p_detachment_ids).toEqual(sectionScope.detachmentIds)
    })

    it('an admin on an empty section sends empty arrays with p_all false (matches nothing, as the queue does)', async () => {
      install({ candidates: [], facts: {} })
      gate.access.mockResolvedValue(adminAccess)
      await listUirAiPendingIds({ storeIds: [], detachmentIds: [] })
      const args = candidateCall()
      expect(args.p_all).toBe(false)
      expect(args.p_store_ids).toEqual([])
      expect(args.p_detachment_ids).toEqual([])
    })
  })

  describe('bounded read pool (5,000 candidates, stubbed transport)', () => {
    // MUTATION: replace the pool with Promise.all over every chunk (selectAllInChunks' shape) -> max in flight 100, red.
    it('never has more than 4 chunk requests in flight, and records the total time', async () => {
      const cands = Array.from({ length: 5000 }, (_, i) => uid(i))
      // every 7th report holds a pending suggestion
      const facts = Object.fromEntries(cands.filter((_, i) => i % 7 === 0).map((c) => [c, 'pending' as const]))
      install({ candidates: cands, facts, delayMs: 2 })
      const t0 = performance.now()
      const out = await listUirAiPendingIds(scope)
      const ms = Math.round(performance.now() - t0)
      console.info(`[timing] listUirAiPendingIds 5,000 candidates, ${stats.chunks.length} read chunks, 2 ms/request stub: ${ms} ms, max in flight ${stats.maxInFlight}`)
      expect(AI_PENDING_READ_CONCURRENCY).toBe(4)
      expect(stats.chunks).toHaveLength(100)
      expect(stats.maxInFlight).toBeGreaterThan(1)   // the pool really overlaps requests
      expect(stats.maxInFlight).toBeLessThanOrEqual(4)
      expect(out.ok && out.ids.length).toBe(Object.keys(facts).length)
    })
  })
})
