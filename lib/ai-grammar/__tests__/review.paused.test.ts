// lib/ai-grammar/__tests__/review.paused.test.ts
//
// U10 server path: a PAUSED budget reservation sends NOTHING to the model, still returns the cached suggestions, and reports
// the unchecked fields — so the panel can say "paused" and never "clean". Same call with the reservation ok ⇒ exactly one
// model call.
//
// What this file does NOT prove (Fable amendment): that a paused reservation writes no `ai_grammar_runs` row. A mocked store
// would prove nothing about that. The real proof is SQL: scripts/test_ai_grammar_reserve_review.sql — `ai_grammar_reserve_review`
// answers `paused` ONLY when `ai_grammar_reserve` yielded no run (supabase/migrations/20261006100100_ai_grammar_reserve_review.sql
// lines 104-111, `if not v_any then status := 'paused'`), and ai_grammar_reserve inserts a run only for what it reserves.
//
// MUTATION: ignore `reserved.status === 'paused'` in review.ts runModel -> the 0-call case is red (the model stub is called).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const s: { reserve: unknown; facts: Record<string, unknown> } = { reserve: { status: 'paused' }, facts: {} }

const reserveReviewRun = vi.hoisted(() => vi.fn())
const reserveRuns = vi.hoisted(() => vi.fn())
const callGrammarModel = vi.hoisted(() => vi.fn())
const insertChecks = vi.hoisted(() => vi.fn())
const finalizeRun = vi.hoisted(() => vi.fn())
const fetchFieldFacts = vi.hoisted(() => vi.fn())

const WHAT = 'guard seen sleep at the post during the night shift'
const HOW = 'the supervisor arrived and found him asleep on a chair'

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          is: () => ({
            maybeSingle: async () => ({
              data: { narrative_rev: 3, who_text: null, what_text: WHAT, when_text: null, where_text: null, why_text: null, how_text: HOW, actions_taken: null },
              error: null,
            }),
          }),
        }),
      }),
    }),
  }),
}))
vi.mock('../budget', () => ({ reserveReviewRun, reserveRuns }))
vi.mock('../claude', () => ({ callGrammarModel }))
vi.mock('../store', () => ({ fetchFieldFacts, finalizeRun, insertChecks }))

import { buildGrammarReview } from '../review'
import { textHash } from '../hash'

const ctx = { kind: 'uir', id: 'u1', userId: 'rev1', eligible: true } as const

beforeEach(() => {
  vi.clearAllMocks()
  reserveReviewRun.mockImplementation(async () => s.reserve)
  callGrammarModel.mockResolvedValue({
    ok: true, latencyMs: 5, usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 },
    fields: { how_text: { text: 'The supervisor arrived and found him asleep on a chair.', categories: ['grammar'] } },
  })
  insertChecks.mockResolvedValue(undefined)
  finalizeRun.mockResolvedValue(undefined)
  // what_text already has a pending check for its CURRENT text (a "cached" suggestion); how_text has none yet (unchecked).
  fetchFieldFacts.mockImplementation(async () => new Map([['u1', {
    what_text: {
      check: {
        id: 'c-what', field: 'what_text', source_hash: textHash(WHAT), original_text: WHAT,
        suggested_text: 'The guard was seen sleeping at the post during the night shift.', drift_flags: [], categories: ['grammar'], rejected: false,
      },
      latest: null, writerKept: false,
    },
  }]]))
})

afterEach(() => { vi.useRealTimers() })

describe('buildGrammarReview — paused budget (U10)', () => {
  it('a paused reservation: view is ready + paused, cached suggestions intact, the unchecked field reported, the model called 0 times', async () => {
    s.reserve = { status: 'paused' }
    const v = await buildGrammarReview(ctx, { allowModelCall: true })
    expect(v).toMatchObject({ status: 'ready', rev: 3, paused: true, uncheckedFields: 1, checkedFields: 1 })
    if (v.status !== 'ready') throw new Error('unreachable')
    expect(v.items.map((i) => i.checkId)).toEqual(['c-what'])
    expect(reserveReviewRun).toHaveBeenCalledTimes(1)
    expect(callGrammarModel).toHaveBeenCalledTimes(0)
    expect(insertChecks).not.toHaveBeenCalled()
  })
  it('the same call with the reservation ok: the model is called exactly once and the new suggestion is stored', async () => {
    s.reserve = { status: 'reserved', runId: 'run-1' }
    // after the call the second read sees both checks
    let reads = 0
    fetchFieldFacts.mockImplementation(async () => {
      reads += 1
      const base = {
        what_text: {
          check: { id: 'c-what', field: 'what_text', source_hash: textHash(WHAT), original_text: WHAT, suggested_text: 'The guard was seen sleeping at the post during the night shift.', drift_flags: [], categories: ['grammar'], rejected: false },
          latest: null, writerKept: false,
        },
      }
      return new Map([['u1', reads === 1 ? base : {
        ...base,
        how_text: { check: { id: 'c-how', field: 'how_text', source_hash: textHash(HOW), original_text: HOW, suggested_text: 'The supervisor arrived and found him asleep on a chair.', drift_flags: [], categories: ['grammar'], rejected: false }, latest: null, writerKept: false },
      }]])
    })
    const v = await buildGrammarReview(ctx, { allowModelCall: true })
    expect(callGrammarModel).toHaveBeenCalledTimes(1)
    // The kind is passed through so the transport picks that kind's API key (ANTHROPIC_API_KEY_UIR for uir).
    expect(callGrammarModel.mock.calls[0][0]).toBe(ctx.kind)
    expect(insertChecks).toHaveBeenCalledTimes(1)
    expect(v).toMatchObject({ status: 'ready', paused: false, uncheckedFields: 0 })
  })

  // 3d-2 (c): the reply carries the resume day, computed on the SERVER from the PHT calendar (spec §17.1 O2: the 1st of the next
  // PHT month). Only Date is faked, so the awaited mocks still settle.
  // MUTATION: compute the month from the UTC clock (new Date().toISOString().slice(0, 7)) instead of getRequestTodayPHT() -> the 16:30Z row is red.
  // MUTATION: add pausedUntil unconditionally (drop the `paused ?` guard) -> the two "carries no resume day" cases are red.
  // MUTATION: use `.from` instead of `.to` in budgetResumeDate -> every row is red.
  it.each([
    ['mid-month', '2026-11-10T04:00:00Z', '2026-12-01'],
    ['15:59Z on 30 Nov is still 30 Nov in PHT', '2026-11-30T15:59:00Z', '2026-12-01'],
    ['16:30Z on 30 Nov is already 1 Dec in PHT, so the pause runs to 1 Jan, not 1 Dec', '2026-11-30T16:30:00Z', '2027-01-01'],
    ['year end: 20 Dec resumes 1 Jan of the next year', '2026-12-20T04:00:00Z', '2027-01-01'],
    ['16:00Z on 31 Dec is 1 Jan PHT', '2026-12-31T16:00:00Z', '2027-02-01'],
  ])('a paused view names the resume day: %s', async (_n, now, until) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(now))
    s.reserve = { status: 'paused' }
    const v = await buildGrammarReview(ctx, { allowModelCall: true })
    expect(v).toMatchObject({ status: 'ready', paused: true, pausedUntil: until })
    expect(callGrammarModel).toHaveBeenCalledTimes(0)
  })

  it('a view that is not paused carries no resume day', async () => {
    s.reserve = { status: 'reserved', runId: 'run-1' }
    const v = await buildGrammarReview(ctx, { allowModelCall: true })
    expect(v).toMatchObject({ status: 'ready', paused: false })
    expect(v).not.toHaveProperty('pausedUntil')
  })

  it('no model call allowed (a mutation response) is never paused and carries no resume day', async () => {
    const v = await buildGrammarReview(ctx, { allowModelCall: false })
    expect(v).toMatchObject({ status: 'ready', paused: false })
    expect(v).not.toHaveProperty('pausedUntil')
    expect(reserveReviewRun).not.toHaveBeenCalled()
  })
})

// The run records WHICH key made the call (ai_grammar_runs.api_key) — 'uir' only when the UIR key is really in effect.
// MUTATION: drop `apiKey` from finalOf() in review.ts -> both rows are red.
describe('buildGrammarReview — the key recorded on the run', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  it.each([
    ['a UIR key is set', 'sk-ant-test-uir', 'uir'],
    ['the UIR key is blank (falls back to the main key)', ' ', 'main'],
  ])('uir review, %s ⇒ finalizeRun gets apiKey %s', async (_n, uirKey, expected) => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-main')
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', uirKey)
    s.reserve = { status: 'reserved', runId: 'run-1' }
    await buildGrammarReview(ctx, { allowModelCall: true })
    expect(finalizeRun).toHaveBeenCalledWith('run-1', expect.any(String), expect.objectContaining({ outcome: 'ok', apiKey: expected }))
  })
  // R4-B2: the key is handed to the RESERVATION (budget.ts writes it right after reserving), not only to finalizeRun.
  it.each([
    ['a UIR key is set', 'sk-ant-test-uir', 'uir'],
    ['the UIR key is blank', ' ', 'main'],
  ])('uir review, %s ⇒ the reservation item carries that key', async (_n, uirKey, expected) => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-main')
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', uirKey)
    s.reserve = { status: 'reserved', runId: 'run-1' }
    await buildGrammarReview(ctx, { allowModelCall: true })
    expect(reserveReviewRun).toHaveBeenCalledWith('rev1', expect.objectContaining({ apiKey: expected }))
  })
  it('the fallback-model reservation after a refusal (ci: opus refuses, sonnet retries) carries the key too', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
    s.reserve = { status: 'reserved', runId: 'run-1' }
    callGrammarModel.mockResolvedValueOnce({ ok: false, outcome: 'refused', errorCode: 'refusal', latencyMs: 5, usage: null })
    reserveRuns.mockResolvedValueOnce({ status: 'reserved', runIds: ['run-2'] })
    await buildGrammarReview({ ...ctx, kind: 'ci' }, { allowModelCall: true })
    expect(reserveRuns).toHaveBeenCalledWith('review', 'rev1', [expect.objectContaining({ apiKey: 'main' })])
  })
  it('a ci review is always the main key, even with a UIR key set', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
    s.reserve = { status: 'reserved', runId: 'run-1' }
    await buildGrammarReview({ ...ctx, kind: 'ci' }, { allowModelCall: true })
    expect(finalizeRun).toHaveBeenCalledWith('run-1', expect.any(String), expect.objectContaining({ apiKey: 'main' }))
  })
})
