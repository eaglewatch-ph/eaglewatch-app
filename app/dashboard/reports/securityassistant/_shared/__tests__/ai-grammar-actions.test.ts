// app/dashboard/reports/securityassistant/_shared/__tests__/ai-grammar-actions.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const assertCanEditCi = vi.hoisted(() => vi.fn())
const assertCanEditUir = vi.hoisted(() => vi.fn())
const assertActiveAccount = vi.hoisted(() => vi.fn())
const getAdminAccess = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const getGrammarModes = vi.hoisted(() => vi.fn())
const grammarConfigured = vi.hoisted(() => vi.fn())
const buildGrammarReview = vi.hoisted(() => vi.fn())
const readCurrentNarrative = vi.hoisted(() => vi.fn())
const fetchFieldFacts = vi.hoisted(() => vi.fn())
const findApplyOp = vi.hoisted(() => vi.fn())
const callApply = vi.hoisted(() => vi.fn())
const callReject = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const readHistory = vi.hoisted(() => vi.fn())
const hasAdminClient = vi.hoisted(() => vi.fn())
const gate = vi.hoisted(() => vi.fn())
let uirRows: Record<string, unknown>[] = []
let ciRows: Record<string, unknown>[] = []
// Recording of the last user-client table read (table + the filters it was given).
type RecordedQuery = { table: string; select: string | null; inIds: string[]; isNull: string[]; eqs: [string, unknown][] }
let lastQuery: RecordedQuery | null = null
let narrativeRow: Record<string, unknown> | null = null

vi.mock('@/lib/rate-limit/wrap', () => ({
  gate,
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 7 }),
}))
vi.mock('@/lib/reports/edit-gates', () => ({ assertCanEditCi, assertCanEditUir }))
vi.mock('@/lib/ai-grammar/active', () => ({ assertActiveAccount }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess, canViewSection: () => true }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView, requireSectionEdit }))
vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<typeof import('@/lib/auth')>()), requireSaOrAdmin }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes, grammarConfigured }))
vi.mock('@/lib/ai-grammar/review', async (orig) => {
  const real = await orig<typeof import('@/lib/ai-grammar/review')>()
  return { ...real, buildGrammarReview, readCurrentNarrative }
})
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient, createAdminClient: () => ({}) }))
vi.mock('@/lib/ai-grammar/store', () => ({ fetchFieldFacts, findApplyOp, callApply, callReject, readHistory }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent,
  AUDIT_ACTIONS: { ai_grammar: { apply: 'ai_grammar.apply', reject: 'ai_grammar.reject', switch: 'ai_grammar.switch', budget: 'ai_grammar.budget', batch_release: 'ai_grammar.batch_release' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      // Serves BOTH readers: getGrammarPendingCounts awaits the chain itself
      // (rows), and the REAL readCurrentNarrative (integration tests that
      // unmock review.ts) ends in .maybeSingle() (one narrative row).
      const q: RecordedQuery = { table, select: null, inIds: [], isNull: [], eqs: [] }
      lastQuery = q
      const chain: Record<string, unknown> = {
        select: (cols: string) => { q.select = cols; return chain },
        in: (_c: string, ids: string[]) => { q.inIds = ids; return chain },
        is: (col: string) => { q.isNull.push(col); return chain },
        eq: (col: string, val: unknown) => { q.eqs.push([col, val]); return chain },
        maybeSingle: async () => ({ data: narrativeRow, error: null }),
        then: (resolve: (v: unknown) => unknown) => resolve({ data: table === 'sa_critical_incidents' ? ciRows.filter((r) => q.inIds.includes(r.id as string)) : uirRows, error: null }),
      }
      return chain
    },
  }),
}))

// getGrammarReview is route-only (3d-2): it lives in lib/ai-grammar/review-entry.ts, not in this 'use server' file.
import { getGrammarReview } from '@/lib/ai-grammar/review-entry'
import { applyGrammar, rejectGrammar, getGrammarPendingCounts, getGrammarHistory } from '../ai-grammar-actions'
import { textHash } from '@/lib/ai-grammar/hash'

const CI = 'c0000000-0000-4000-8000-000000000001'
const UIR = 'd0000000-0000-4000-8000-000000000001'
const CHECK = 'c7000000-0000-4000-8000-000000000001'
const OP = 'c8000000-0000-4000-8000-000000000001'
const redirectErr = () => Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
const forbiddenErr = () => new Error('Forbidden: SA or admin role required')
const ORIG = 'guard seen sleep'
const SUGG = 'The guard was seen sleeping.'
const pendingFacts = (id: string) => new Map([[id, { what_text: { check: { id: CHECK, field: 'what_text', source_hash: textHash(ORIG), original_text: ORIG, suggested_text: SUGG, drift_flags: [], categories: ['grammar'], rejected: false }, latest: null, writerKept: false } }]])
const rejectedFacts = (id: string) => { const m = pendingFacts(id); const f = m.get(id)!.what_text; f.check.rejected = true; return m }

beforeEach(() => {
  vi.clearAllMocks()
  gate.mockResolvedValue({ allowed: true })
  assertActiveAccount.mockResolvedValue({ ok: true, userId: 'u1' })
  getGrammarModes.mockResolvedValue({ ci_review: 'on', uir_review: 'on', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' })
  grammarConfigured.mockReturnValue(true)
  hasAdminClient.mockReturnValue(true)
  getAdminAccess.mockResolvedValue({ isSuperAdmin: false, isAdmin: false })
  requireSectionView.mockResolvedValue({ ok: true, access: {} })
  requireSectionEdit.mockResolvedValue({ ok: true })
  requireSaOrAdmin.mockResolvedValue({ userId: 'u1', isAdmin: false })
  assertCanEditCi.mockResolvedValue({ ok: true, userId: 'u1', isAdmin: false, row: { status: 'resolved', narrative_rev: 3 } })
  buildGrammarReview.mockResolvedValue({ status: 'ready', rev: 3, current: {}, items: [], checkedFields: 0, paused: false })
  readCurrentNarrative.mockResolvedValue({ rev: 3, current: { what_text: ORIG } })
  readHistory.mockResolvedValue([])
  fetchFieldFacts.mockResolvedValue(pendingFacts(CI))
  findApplyOp.mockResolvedValue(null)
  callApply.mockResolvedValue({ newRev: 4, appliedAt: '2026-09-25T00:00:00Z' })
  callReject.mockResolvedValue('ok')
  narrativeRow = { narrative_rev: 3, what_text: ORIG }
  ciRows = []
  lastQuery = null
  uirRows = [{ id: UIR, who_text: null, what_text: ORIG, where_text: null, why_text: null, how_text: null, actions_taken: null }]
})

describe('getGrammarReview', () => {
  it('an inactive account is refused BEFORE the switch is even read', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'hidden' })
    expect(getGrammarModes).not.toHaveBeenCalled()
    expect(buildGrammarReview).not.toHaveBeenCalled()
  })
  it('switch off ⇒ hidden, gate never consulted, model never called', async () => {
    getGrammarModes.mockResolvedValue({ ci_review: 'off', uir_review: 'off', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'hidden' })
    expect(assertCanEditCi).not.toHaveBeenCalled()
    expect(buildGrammarReview).not.toHaveBeenCalled()
  })
  it('pilot ⇒ hidden for a normal reviewer, shown for a super admin', async () => {
    getGrammarModes.mockResolvedValue({ ci_review: 'pilot', uir_review: 'off', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'hidden' })
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, isAdmin: true })
    expect((await getGrammarReview('ci', CI)).status).toBe('ready')
  })
  it('no API key, nothing cached ⇒ not_configured, built WITHOUT a model call', async () => {
    grammarConfigured.mockReturnValue(false)
    buildGrammarReview.mockResolvedValue({ status: 'ready', rev: 3, current: {}, items: [], checkedFields: 0, paused: false })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'not_configured' })
    expect(buildGrammarReview).toHaveBeenCalledTimes(1)
    expect(buildGrammarReview.mock.calls[0][1]).toEqual({ allowModelCall: false })
  })
  it('no API key, cached suggestions ⇒ ready view flagged notConfigured, model never allowed (no reservation)', async () => {
    grammarConfigured.mockReturnValue(false)
    buildGrammarReview.mockResolvedValue({ status: 'ready', rev: 3, current: {}, items: [{ checkId: CHECK }], checkedFields: 1, paused: false })
    const v = await getGrammarReview('ci', CI)
    expect(v).toMatchObject({ status: 'ready', notConfigured: true, items: [{ checkId: CHECK }] })
    expect(buildGrammarReview.mock.calls.every((c) => c[1].allowModelCall === false)).toBe(true)
    expect(buildGrammarReview).toHaveBeenCalledTimes(1)
  })
  it('no API key, ineligible report ⇒ the ineligible view passes through unflagged', async () => {
    grammarConfigured.mockReturnValue(false)
    buildGrammarReview.mockResolvedValue({ status: 'ineligible' })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'ineligible' })
  })
  it('no service-role client ⇒ fully not_configured, before ANY gate or build', async () => {
    hasAdminClient.mockReturnValue(false)
    expect(await getGrammarReview('uir', UIR)).toEqual({ status: 'not_configured' })
    expect(assertCanEditCi).not.toHaveBeenCalled()
    expect(assertCanEditUir).not.toHaveBeenCalled()
    expect(buildGrammarReview).not.toHaveBeenCalled()
  })
  it('a configured key still allows the model call', async () => {
    await getGrammarReview('ci', CI)
    expect(buildGrammarReview.mock.calls[0][1]).toEqual({ allowModelCall: true })
  })
  it('gate denial ⇒ hidden and no model call', async () => {
    assertCanEditCi.mockResolvedValue({ ok: false, error: 'nope' })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'hidden' })
    expect(buildGrammarReview).not.toHaveBeenCalled()
  })
  it('passes eligibility from the gated row (email_sent ⇒ not eligible)', async () => {
    assertCanEditCi.mockResolvedValue({ ok: true, userId: 'u1', isAdmin: false, row: { status: 'email_sent', narrative_rev: 3 } })
    await getGrammarReview('ci', CI)
    expect(buildGrammarReview.mock.calls[0][0]).toMatchObject({ eligible: false })
  })
  it('budget-paused ⇒ the REAL buildGrammarReview returns paused:true with a cached pending suggestion still listed AND an unchecked field left unchecked (integration, not mocked)', async () => {
    vi.doUnmock('@/lib/ai-grammar/review')
    vi.resetModules()
    // Codex recheck finding 8: the ambient `readCurrentNarrative` mock (top
    // of this describe block) only sets `what_text`, and `pendingFacts(CI)`
    // already has a cached check for exactly that field — so EVERY field
    // already had a suggestion and `runModel`/`reserveRuns` was never
    // actually invoked; the "paused" branch below only looked exercised.
    // Override the narrative here with a SECOND field, `how_text`, that has
    // NO existing fact — genuinely `needs_check`, forcing a real
    // reserveRuns() call this test can observe returning 'paused'.
    readCurrentNarrative.mockResolvedValue({ rev: 3, current: { what_text: ORIG, how_text: 'nag roving si guard' } })
    narrativeRow = { narrative_rev: 3, what_text: ORIG, how_text: 'nag roving si guard' } // the REAL readCurrentNarrative reads this
    fetchFieldFacts.mockResolvedValue(pendingFacts(CI)) // still only what_text has a cached check
    // Re-import with the real buildGrammarReview but a mocked reserveRuns
    // reporting 'paused' — proves the review path itself, not just the action wrapper.
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun: vi.fn().mockResolvedValue({ status: 'paused' }) }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    const view = await real({ kind: 'ci', id: CI, userId: 'u1', eligible: true }, { allowModelCall: true })
    // The pre-existing cached suggestion for what_text is shown regardless
    // of the pause; how_text needed a fresh call, got refused by the pause,
    // and contributes NO item (nothing to show — it is neither pending nor
    // clean), so `items` still has EXACTLY the one cached entry.
    expect(view).toMatchObject({ status: 'ready', paused: true, uncheckedFields: 1, items: [{ checkId: CHECK }] })
    vi.doUnmock('@/lib/ai-grammar/budget')
  })
  it('bad kind or id ⇒ hidden', async () => {
    expect(await getGrammarReview('x', CI)).toEqual({ status: 'hidden' })
    expect(await getGrammarReview('ci', 'not-a-uuid')).toEqual({ status: 'hidden' })
  })
  it('P2-15: refused primary falls back to a working model ⇒ the stored check references the FALLBACK run, never the refused primary (integration, not mocked)', async () => {
    vi.doUnmock('@/lib/ai-grammar/review')
    vi.resetModules()
    const reserveReviewRun = vi.fn().mockResolvedValueOnce({ status: 'reserved', runId: 'run-primary' })
    const reserveRuns = vi.fn().mockResolvedValueOnce({ status: 'reserved', runIds: ['run-fallback'] })
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns, reserveReviewRun }))
    const callGrammarModel = vi.fn()
      .mockResolvedValueOnce({ ok: false, model: 'claude-opus-5-5', outcome: 'refused', errorCode: 'refusal:cyber', billing: 'uncertain', usage: null, latencyMs: 1 })
      .mockResolvedValueOnce({ ok: true, model: 'claude-sonnet-5', fields: { what_text: { text: SUGG, categories: ['grammar'] } }, usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 }, latencyMs: 1 })
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel }))
    const finalizeRunSpy = vi.fn()
    const insertChecksSpy = vi.fn()
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun: finalizeRunSpy, insertChecks: insertChecksSpy, fetchFieldFacts: vi.fn().mockResolvedValue(new Map()) }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    await real({ kind: 'ci', id: CI, userId: 'u1', eligible: true }, { allowModelCall: true })

    // Primary reservation was requested with the CI model; the fallback
    // reservation with claude-sonnet-5 and its OWN estimate (not reused from
    // the primary's, since the two models price differently).
    expect(reserveReviewRun).toHaveBeenCalledTimes(1)
    expect(reserveReviewRun.mock.calls[0][1]).toMatchObject({ model: 'claude-opus-5-5' })
    expect(reserveRuns).toHaveBeenCalledTimes(1)
    expect(reserveRuns.mock.calls[0][2][0]).toMatchObject({ model: 'claude-sonnet-5' })
    expect(reserveReviewRun.mock.calls[0][1].estimatedCostUsd).not.toBe(reserveRuns.mock.calls[0][2][0].estimatedCostUsd)

    // The refused primary run is finalized as refused with its estimate kept
    // (billing uncertain, no usage); the fallback run is finalized ok.
    expect(finalizeRunSpy).toHaveBeenCalledWith('run-primary', 'claude-opus-5-5', expect.objectContaining({ outcome: 'refused', costUncertain: true }))
    expect(finalizeRunSpy).toHaveBeenCalledWith('run-fallback', 'claude-sonnet-5', expect.objectContaining({ outcome: 'ok' }))

    // The stored check's run_id is the FALLBACK run, never the primary's.
    expect(insertChecksSpy).toHaveBeenCalledTimes(1)
    const rows = insertChecksSpy.mock.calls[0][0]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ field: 'what_text', run_id: 'run-fallback' })

    vi.doUnmock('@/lib/ai-grammar/budget')
    vi.doUnmock('@/lib/ai-grammar/claude')
    vi.doUnmock('@/lib/ai-grammar/store')
  })
})

describe('getGrammarReview — in-flight + honest counts (3a, integration — real buildGrammarReview)', () => {
  it('in_flight ⇒ the REAL builder returns checking:true, makes NO model call, and leaves the field unchecked (integration)', async () => {
    vi.doUnmock('@/lib/ai-grammar/review')
    vi.resetModules()
    readCurrentNarrative.mockResolvedValue({ rev: 3, current: { what_text: ORIG, how_text: 'nag roving si guard' } })
    narrativeRow = { narrative_rev: 3, what_text: ORIG, how_text: 'nag roving si guard' }
    fetchFieldFacts.mockResolvedValue(pendingFacts(CI))
    vi.doMock('@/lib/ai-grammar/store', () => ({ fetchFieldFacts, finalizeRun: vi.fn(), insertChecks: vi.fn() }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun: vi.fn().mockResolvedValue({ status: 'in_flight' }) }))
    const callGrammarModel = vi.fn()
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    const view = await real({ kind: 'ci', id: CI, userId: 'u1', eligible: true }, { allowModelCall: true })
    expect(view).toMatchObject({ status: 'ready', checking: true, paused: false, uncheckedFields: 1, items: [{ checkId: CHECK }] })
    expect(callGrammarModel).not.toHaveBeenCalled()
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('allowModelCall:false (every apply/reject response) counts unchecked fields and never reserves (integration)', async () => {
    vi.doUnmock('@/lib/ai-grammar/review')
    vi.resetModules()
    readCurrentNarrative.mockResolvedValue({ rev: 3, current: { what_text: ORIG, how_text: 'nag roving si guard' } })
    narrativeRow = { narrative_rev: 3, what_text: ORIG, how_text: 'nag roving si guard' }
    fetchFieldFacts.mockResolvedValue(pendingFacts(CI))
    const reserveReviewRun = vi.fn()
    vi.doMock('@/lib/ai-grammar/store', () => ({ fetchFieldFacts, finalizeRun: vi.fn(), insertChecks: vi.fn() }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    const view = await real({ kind: 'ci', id: CI, userId: 'u1', eligible: true }, { allowModelCall: false })
    expect(view).toMatchObject({ status: 'ready', paused: false, uncheckedFields: 1, checkedFields: 1 })
    expect(reserveReviewRun).not.toHaveBeenCalled()
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget')
  })
})

describe('review claim lifecycle (3a, integration — real buildGrammarReview)', () => {
  const OK = (model: string, field = 'what_text') => ({ ok: true, model, fields: { [field]: { text: SUGG, categories: ['grammar'] } }, usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 }, latencyMs: 1 })
  const REFUSED = { ok: false, model: 'claude-opus-5-5', outcome: 'refused', errorCode: 'refusal:cyber', billing: 'uncertain', usage: null, latencyMs: 1 }
  const ctx = { kind: 'ci' as const, id: CI, userId: 'u1', eligible: true }
  it('the run stays pending (NOT finalized) until its checks are published — boundary: model answered, checks not yet written', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG }
    let publish: () => void = () => {}
    const insertChecks = vi.fn(() => new Promise<void>((r) => { publish = r }))
    const finalizeRun = vi.fn().mockResolvedValue(undefined)
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun, insertChecks, fetchFieldFacts: vi.fn().mockResolvedValue(new Map()) }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun: vi.fn().mockResolvedValue({ status: 'reserved', runId: 'run-a' }) }))
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel: vi.fn().mockResolvedValue(OK('claude-opus-5-5')) }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    const p = real(ctx, { allowModelCall: true })
    await vi.waitFor(() => expect(insertChecks).toHaveBeenCalledTimes(1))
    expect(finalizeRun).not.toHaveBeenCalled()   // the claim is still held while checks are being published
    publish()
    await p
    expect(finalizeRun).toHaveBeenCalledWith('run-a', 'claude-opus-5-5', expect.objectContaining({ outcome: 'ok' }))
    expect(insertChecks.mock.invocationCallOrder[0]).toBeLessThan(finalizeRun.mock.invocationCallOrder[0])
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('a refused primary stays pending while the fallback is reserved and called — boundary: between refusal and fallback', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG }
    let admitFallback: (v: unknown) => void = () => {}
    const reserveRuns = vi.fn(() => new Promise((r) => { admitFallback = r }))
    const insertChecks = vi.fn().mockResolvedValue(undefined)
    const finalizeRun = vi.fn().mockResolvedValue(undefined)
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun, insertChecks, fetchFieldFacts: vi.fn().mockResolvedValue(new Map()) }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns, reserveReviewRun: vi.fn().mockResolvedValue({ status: 'reserved', runId: 'run-p' }) }))
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel: vi.fn().mockResolvedValueOnce(REFUSED).mockResolvedValueOnce(OK('claude-sonnet-5')) }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    const p = real(ctx, { allowModelCall: true })
    await vi.waitFor(() => expect(reserveRuns).toHaveBeenCalledTimes(1))
    expect(finalizeRun).not.toHaveBeenCalled()   // the refused primary has NOT released the claim
    admitFallback({ status: 'reserved', runIds: ['run-fb'] })
    await p
    expect(insertChecks.mock.calls[0][0][0]).toMatchObject({ run_id: 'run-fb' })
    expect(finalizeRun).toHaveBeenCalledWith('run-p', 'claude-opus-5-5', expect.objectContaining({ outcome: 'refused' }))
    expect(finalizeRun).toHaveBeenCalledWith('run-fb', 'claude-sonnet-5', expect.objectContaining({ outcome: 'ok' }))
    expect(Math.min(...finalizeRun.mock.invocationCallOrder)).toBeGreaterThan(insertChecks.mock.invocationCallOrder[0])
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('already_checked (another request published after this one classified) ⇒ re-read, no model call for it, and only the rest is sent', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG, how_text: 'nag roving si guard' }
    const fetchFieldFacts = vi.fn()
      .mockResolvedValueOnce(new Map())            // first classification: both fields unchecked (stale)
      .mockResolvedValue(pendingFacts(CI))          // after the re-read: what_text has a published check
    const reserveReviewRun = vi.fn()
      .mockResolvedValueOnce({ status: 'already_checked' })
      .mockResolvedValueOnce({ status: 'reserved', runId: 'run-b' })
    const callGrammarModel = vi.fn().mockResolvedValue(OK('claude-opus-5-5', 'how_text'))
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun: vi.fn().mockResolvedValue(undefined), insertChecks: vi.fn().mockResolvedValue(undefined), fetchFieldFacts }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun }))
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    await real(ctx, { allowModelCall: true })
    expect(reserveReviewRun).toHaveBeenCalledTimes(2)
    expect(reserveReviewRun.mock.calls[1][1].sentTexts).toEqual({ how_text: 'nag roving si guard' })
    expect(callGrammarModel).toHaveBeenCalledTimes(1)
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('already_checked twice with a field still unchecked ⇒ checking:true (poll), never a third reservation', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG, how_text: 'nag roving si guard' }
    const reserveReviewRun = vi.fn().mockResolvedValue({ status: 'already_checked' })
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun: vi.fn(), insertChecks: vi.fn(), fetchFieldFacts: vi.fn().mockResolvedValue(new Map()) }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun }))
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel: vi.fn() }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    expect(await real(ctx, { allowModelCall: true })).toMatchObject({ status: 'ready', checking: true, uncheckedFields: 2 })
    expect(reserveReviewRun).toHaveBeenCalledTimes(2)
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('near the cap the fallback is refused while the primary is pending ⇒ the refusal stands (error), nothing is published, only the primary is finalized', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG }
    const insertChecks = vi.fn()
    const finalizeRun = vi.fn().mockResolvedValue(undefined)
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun, insertChecks, fetchFieldFacts: vi.fn().mockResolvedValue(new Map()) }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({
      reserveRuns: vi.fn().mockResolvedValue({ status: 'paused' }),
      reserveReviewRun: vi.fn().mockResolvedValue({ status: 'reserved', runId: 'run-p' }),
    }))
    const callGrammarModel = vi.fn().mockResolvedValueOnce(REFUSED)
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    expect(await real(ctx, { allowModelCall: true })).toEqual({ status: 'error', message: "Couldn't check grammar right now." })
    expect(callGrammarModel).toHaveBeenCalledTimes(1)
    expect(insertChecks).not.toHaveBeenCalled()
    expect(finalizeRun).toHaveBeenCalledTimes(1)
    expect(finalizeRun).toHaveBeenCalledWith('run-p', 'claude-opus-5-5', expect.objectContaining({ outcome: 'refused' }))
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('a failed publish still RELEASES the claim (every reserved run is finalized) and surfaces as an error', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG }
    const finalizeRun = vi.fn().mockResolvedValue(undefined)
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun, insertChecks: vi.fn().mockRejectedValue(new Error('insert failed')), fetchFieldFacts: vi.fn().mockResolvedValue(new Map()) }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun: vi.fn().mockResolvedValue({ status: 'reserved', runId: 'run-a' }) }))
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel: vi.fn().mockResolvedValue(OK('claude-opus-5-5')) }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    await expect(real(ctx, { allowModelCall: true })).rejects.toThrow(/insert failed/)
    expect(finalizeRun).toHaveBeenCalledWith('run-a', 'claude-opus-5-5', expect.objectContaining({ outcome: 'ok' }))
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('a THROWN primary model call still RELEASES the claim — the run is finalized as an uncertain-cost error, nothing is published, the throw surfaces', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG }
    const finalizeRun = vi.fn().mockResolvedValue(undefined)
    const insertChecks = vi.fn()
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun, insertChecks, fetchFieldFacts: vi.fn().mockResolvedValue(new Map()) }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun: vi.fn().mockResolvedValue({ status: 'reserved', runId: 'run-a' }) }))
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel: vi.fn().mockRejectedValue(new Error('model exploded')) }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    await expect(real(ctx, { allowModelCall: true })).rejects.toThrow(/model exploded/)
    expect(insertChecks).not.toHaveBeenCalled()
    expect(finalizeRun).toHaveBeenCalledTimes(1)
    // It may have been billed: the estimate is kept (costUncertain), never priced at $0.
    expect(finalizeRun).toHaveBeenCalledWith('run-a', 'claude-opus-5-5', expect.objectContaining({ outcome: 'error', errorCode: 'unknown', costUncertain: true }))
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('a THROWING fallback reservation (reserveRuns) still RELEASES the primary claim — the refused primary is finalized, no fallback call, nothing published', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG }
    const finalizeRun = vi.fn().mockResolvedValue(undefined)
    const insertChecks = vi.fn()
    vi.doMock('@/lib/ai-grammar/store', () => ({ finalizeRun, insertChecks, fetchFieldFacts: vi.fn().mockResolvedValue(new Map()) }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({
      reserveRuns: vi.fn().mockRejectedValue(new Error('reserve exploded')),
      reserveReviewRun: vi.fn().mockResolvedValue({ status: 'reserved', runId: 'run-p' }),
    }))
    const callGrammarModel = vi.fn().mockResolvedValueOnce(REFUSED)
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    await expect(real(ctx, { allowModelCall: true })).rejects.toThrow(/reserve exploded/)
    expect(callGrammarModel).toHaveBeenCalledTimes(1)
    expect(insertChecks).not.toHaveBeenCalled()
    expect(finalizeRun).toHaveBeenCalledTimes(1)
    expect(finalizeRun).toHaveBeenCalledWith('run-p', 'claude-opus-5-5', expect.objectContaining({ outcome: 'refused' }))
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
})

describe('getGrammarReview — UIR: sheet open, then detail open, then a concurrent open (configured path, model stub) (3c)', () => {
  const OK = (model: string, field = 'what_text') => ({ ok: true, model, fields: { [field]: { text: SUGG, categories: ['grammar'] } }, usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 }, latencyMs: 1 })
  const uirCtx = { kind: 'uir' as const, id: UIR, userId: 'u1', eligible: true }
  it('the model is called ONCE across sheet → detail: the second open finds the stored check and reserves nothing', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG }
    let stored = false
    const fetchFieldFacts = vi.fn().mockImplementation(async () => (stored ? pendingFacts(UIR) : new Map()))
    const insertChecks = vi.fn().mockImplementation(async () => { stored = true })
    const reserveReviewRun = vi.fn().mockResolvedValue({ status: 'reserved', runId: 'run-a' })
    const callGrammarModel = vi.fn().mockResolvedValue(OK('claude-sonnet-5', 'what_text'))
    vi.doMock('@/lib/ai-grammar/store', () => ({ fetchFieldFacts, insertChecks, finalizeRun: vi.fn().mockResolvedValue(undefined) }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun }))
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    const first = await real(uirCtx, { allowModelCall: true })    // the queue sheet
    const second = await real(uirCtx, { allowModelCall: true })   // "Open Full Editor" → the detail page
    expect(callGrammarModel).toHaveBeenCalledTimes(1)
    expect(reserveReviewRun).toHaveBeenCalledTimes(1)
    expect(first).toMatchObject({ status: 'ready' })
    expect(second).toMatchObject({ status: 'ready', items: [{ checkId: CHECK }] })
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
  it('a CONCURRENT second open (another tab, the detail while the sheet is still checking) gets checking:true and makes NO model call', async () => {
    vi.doUnmock('@/lib/ai-grammar/review'); vi.resetModules()
    narrativeRow = { narrative_rev: 3, what_text: ORIG }
    const callGrammarModel = vi.fn()
    vi.doMock('@/lib/ai-grammar/store', () => ({ fetchFieldFacts: vi.fn().mockResolvedValue(new Map()), insertChecks: vi.fn(), finalizeRun: vi.fn() }))
    vi.doMock('@/lib/ai-grammar/budget', () => ({ reserveRuns: vi.fn(), reserveReviewRun: vi.fn().mockResolvedValue({ status: 'in_flight' }) }))
    vi.doMock('@/lib/ai-grammar/claude', () => ({ callGrammarModel }))
    const { buildGrammarReview: real } = await import('@/lib/ai-grammar/review')
    const view = await real(uirCtx, { allowModelCall: true })
    expect(view).toMatchObject({ status: 'ready', checking: true })
    expect(callGrammarModel).not.toHaveBeenCalled()
    vi.doUnmock('@/lib/ai-grammar/store'); vi.doUnmock('@/lib/ai-grammar/budget'); vi.doUnmock('@/lib/ai-grammar/claude')
  })
})

describe('gate throws (redirect + denial)', () => {
  const input = { opId: OP, rev: 3, items: [{ checkId: CHECK, finalText: SUGG }] }
  it('review: a redirect thrown by the gate propagates', async () => {
    assertCanEditUir.mockRejectedValue(redirectErr())
    await expect(getGrammarReview('uir', UIR)).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT/) })
  })
  it('apply: a redirect thrown by the gate propagates', async () => {
    assertCanEditUir.mockRejectedValue(redirectErr())
    await expect(applyGrammar('uir', UIR, input)).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT/) })
  })
  it('reject: a redirect thrown by the gate propagates', async () => {
    assertCanEditUir.mockRejectedValue(redirectErr())
    await expect(rejectGrammar('uir', UIR, CHECK)).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT/) })
  })
  it('review: a Forbidden denial (supervisor on a UIR) ⇒ hidden, not error', async () => {
    assertCanEditUir.mockRejectedValue(forbiddenErr())
    expect(await getGrammarReview('uir', UIR)).toEqual({ status: 'hidden' })
    expect(buildGrammarReview).not.toHaveBeenCalled()
  })
  it('apply: a Forbidden denial ⇒ clear non-retry error (not ambiguous), no RPC', async () => {
    assertCanEditUir.mockRejectedValue(forbiddenErr())
    const r = await applyGrammar('uir', UIR, input)
    expect(r).toMatchObject({ error: expect.stringMatching(/permission/) })
    expect((r as { ambiguous?: boolean }).ambiguous).toBeUndefined()
    expect(callApply).not.toHaveBeenCalled()
  })
  it('reject: a Forbidden denial ⇒ permission error, not "try again"', async () => {
    assertCanEditUir.mockRejectedValue(forbiddenErr())
    const r = await rejectGrammar('uir', UIR, CHECK)
    expect(r).toMatchObject({ error: expect.stringMatching(/permission/) })
    expect(callReject).not.toHaveBeenCalled()
  })
})

describe('applyGrammar', () => {
  const input = { opId: OP, rev: 3, items: [{ checkId: CHECK, finalText: SUGG }] }
  it('keyless mutation view ⇒ notConfigured:true (unchecked fields are never shown as clean)', async () => {
    grammarConfigured.mockReturnValue(false)
    buildGrammarReview.mockResolvedValue({ status: 'ready', rev: 3, current: {}, items: [], checkedFields: 0, uncheckedFields: 1, paused: false })
    const r = await applyGrammar('ci', CI, input)
    expect(r).toMatchObject({ ok: true, data: { view: { status: 'ready', notConfigured: true, uncheckedFields: 1 } } })
  })
  it('with a key the mutation view carries no notConfigured flag', async () => {
    buildGrammarReview.mockResolvedValue({ status: 'ready', rev: 3, current: {}, items: [], checkedFields: 0, uncheckedFields: 1, paused: false })
    const r = await applyGrammar('ci', CI, input)
    expect((r as { data: { view: object } }).data.view).not.toHaveProperty('notConfigured')
  })
  it('applies through the RPC with a fingerprint and audits', async () => {
    const r = await applyGrammar('ci', CI, input)
    expect(r).toMatchObject({ ok: true, data: { receipt: { newRev: 4 } } })
    expect(callApply.mock.calls[0][0]).toMatchObject({ kind: 'ci', reportId: CI, opId: OP, actor: 'u1', expectedRev: 3, items: [{ check_id: CHECK, final_text: SUGG }] })
    expect(callApply.mock.calls[0][0].fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'ai_grammar.apply', resourceType: 'sa_critical_incident', resourceId: CI }))
  })
  it('an inactive account is refused before the gate', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await applyGrammar('ci', CI, input)).toMatchObject({ error: expect.any(String) })
    expect(callApply).not.toHaveBeenCalled()
  })
  it('existing op with the same fingerprint ⇒ stored receipt BEFORE any state filtering', async () => {
    await applyGrammar('ci', CI, input)
    const fp = callApply.mock.calls[0][0].fingerprint
    callApply.mockClear()
    findApplyOp.mockResolvedValue({ op_id: OP, kind: 'ci', report_id: CI, actor: 'u1', fingerprint: fp, new_rev: 4, created_at: 't' })
    readCurrentNarrative.mockResolvedValue({ rev: 4, current: { what_text: SUGG } })
    const r = await applyGrammar('ci', CI, input)
    expect(r).toMatchObject({ ok: true, data: { receipt: { newRev: 4 } } })
    expect(callApply).not.toHaveBeenCalled()
  })
  it('a check that is no longer pending ⇒ whole batch conflict, RPC not called', async () => {
    readCurrentNarrative.mockResolvedValue({ rev: 3, current: { what_text: 'someone edited it' } })
    fetchFieldFacts.mockResolvedValue(new Map())
    const r = await applyGrammar('ci', CI, input)
    expect(r).toMatchObject({ error: expect.stringMatching(/changed since the check/) })
    expect(callApply).not.toHaveBeenCalled()
  })
  it('final text equal to the original ⇒ refused (use Reject)', async () => {
    expect(await applyGrammar('ci', CI, { ...input, items: [{ checkId: CHECK, finalText: ORIG }] })).toMatchObject({ error: expect.stringMatching(/Reject/) })
  })
  describe('CRLF (pilot blocker): the column and the stored suggestion are CRLF; an Edit comes back from the textarea in LF', () => {
    const ORIG_ML = 'guard seen sleep\r\nat post 2'
    const SUGG_ML = 'The guard was seen sleeping\r\nat Post 2.'
    beforeEach(() => {
      const m = pendingFacts(CI); const c = m.get(CI)!.what_text.check
      c.original_text = ORIG_ML; c.suggested_text = SUGG_ML; c.source_hash = textHash(ORIG_ML)
      fetchFieldFacts.mockResolvedValue(m)
      readCurrentNarrative.mockResolvedValue({ rev: 3, current: { what_text: ORIG_ML } })
    })
    // MUTATION: pass it.finalText through as-is (no matchNewlines) → final_text is LF and the source is "ai_edited".
    it('an untouched Edit (LF) is written CRLF and audited ai_approved', async () => {
      const r = await applyGrammar('ci', CI, { ...input, items: [{ checkId: CHECK, finalText: 'The guard was seen sleeping\nat Post 2.' }] })
      expect(r).toMatchObject({ ok: true })
      expect(callApply.mock.calls[0][0].items).toEqual([{ check_id: CHECK, final_text: SUGG_ML }])
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ source: 'ai_approved' }) }))
    })
    it('a real edit is written CRLF and audited ai_edited', async () => {
      await applyGrammar('ci', CI, { ...input, items: [{ checkId: CHECK, finalText: 'The guard was asleep\nat Post 2.' }] })
      expect(callApply.mock.calls[0][0].items).toEqual([{ check_id: CHECK, final_text: 'The guard was asleep\r\nat Post 2.' }])
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ source: 'ai_edited' }) }))
    })
    // MUTATION: drop the post-conversion length check → the 20,001-character CRLF text reaches the RPC.
    it('the length cap holds AFTER the CRLF conversion (an LF draft at the cap with one line break is refused)', async () => {
      const lf = 'a'.repeat(9_999) + '\n' + 'b'.repeat(10_000)               // 20,000 in LF → 20,001 as CRLF
      expect(await applyGrammar('ci', CI, { ...input, items: [{ checkId: CHECK, finalText: lf }] })).toMatchObject({ error: expect.stringMatching(/too long/) })
      expect(callApply).not.toHaveBeenCalled()
    })
    it('an LF draft that still fits after the conversion is applied', async () => {
      const lf = 'a'.repeat(9_999) + '\n' + 'b'.repeat(9_999)                // 19,999 in LF → 20,000 as CRLF
      expect(await applyGrammar('ci', CI, { ...input, items: [{ checkId: CHECK, finalText: lf }] })).toMatchObject({ ok: true })
      expect(callApply.mock.calls[0][0].items[0].final_text).toHaveLength(20_000)
    })
    it('an Edit back to the original (LF) is still refused (use Reject)', async () => {
      expect(await applyGrammar('ci', CI, { ...input, items: [{ checkId: CHECK, finalText: 'guard seen sleep\nat post 2' }] })).toMatchObject({ error: expect.stringMatching(/Reject/) })
      expect(callApply).not.toHaveBeenCalled()
    })
  })
  it('RPC conflict (null) with the report rev MOVED ⇒ edit-conflict error with a fresh view', async () => {
    callApply.mockResolvedValue(null)
    readCurrentNarrative.mockResolvedValueOnce({ rev: 3, current: { what_text: ORIG } }).mockResolvedValue({ rev: 4, current: { what_text: ORIG } })
    expect(await applyGrammar('ci', CI, input)).toMatchObject({ error: expect.stringMatching(/changed since the check/), view: expect.any(Object) })
  })
  it('RPC transport error ⇒ AMBIGUOUS (the client must retry with the same op id)', async () => {
    callApply.mockRejectedValue(new Error('fetch failed'))
    expect(await applyGrammar('ci', CI, input)).toMatchObject({ ambiguous: true, error: expect.any(String) })
  })
  it('RPC empty + rev UNCHANGED (lost authority / left the reviewable state) ⇒ neutral refresh error, NOT the edit-conflict wording', async () => {
    callApply.mockResolvedValue(null)
    const r = await applyGrammar('ci', CI, input)
    expect(r).toMatchObject({ error: expect.stringMatching(/can no longer be changed here/) })
    expect((r as { error: string }).error).not.toMatch(/changed since the check/)
  })
  it('RPC empty + report no longer readable by the user ⇒ neutral refresh error', async () => {
    callApply.mockResolvedValue(null)
    readCurrentNarrative.mockResolvedValueOnce({ rev: 3, current: { what_text: ORIG } }).mockResolvedValue(null)
    const r = await applyGrammar('ci', CI, input)
    expect(r).toMatchObject({ error: expect.stringMatching(/can no longer be changed here/) })
  })
  it('duplicate checkIds ⇒ Invalid request before any gate or DB call', async () => {
    const r = await applyGrammar('ci', CI, { ...input, items: [{ checkId: CHECK, finalText: SUGG }, { checkId: CHECK, finalText: SUGG + '!' }] })
    expect(r).toEqual({ error: 'Invalid request.' })
    expect(assertCanEditCi).not.toHaveBeenCalled()
    expect(findApplyOp).not.toHaveBeenCalled()
    expect(callApply).not.toHaveBeenCalled()
  })
  it('a null item ⇒ Invalid request (not a thrown TypeError / AMBIGUOUS)', async () => {
    const r = await applyGrammar('ci', CI, { ...input, items: [null as never] })
    expect(r).toEqual({ error: 'Invalid request.' })
    expect(callApply).not.toHaveBeenCalled()
  })
  it('a null input ⇒ Invalid request', async () => {
    expect(await applyGrammar('ci', CI, null as never)).toEqual({ error: 'Invalid request.' })
  })
  it('a failure BEFORE the RPC (pre-read) ⇒ plain retryable error, NOT ambiguous', async () => {
    readCurrentNarrative.mockRejectedValue(new Error('db down'))
    const r = await applyGrammar('ci', CI, input)
    expect(r).toMatchObject({ error: expect.any(String) })
    expect((r as { ambiguous?: boolean }).ambiguous).toBeUndefined()
    expect((r as { error: string }).error).not.toMatch(/couldn't confirm/i)
    expect(callApply).not.toHaveBeenCalled()
  })
  it('no API key ⇒ apply STILL succeeds on an existing check: no reservation, no model call', async () => {
    grammarConfigured.mockReturnValue(false)
    const r = await applyGrammar('ci', CI, input)
    expect(r).toMatchObject({ ok: true, data: { receipt: { newRev: 4 } } })
    expect(callApply).toHaveBeenCalledTimes(1)
    expect(assertCanEditCi).toHaveBeenCalled() // every other gate still runs
    expect(buildGrammarReview.mock.calls.every((c) => c[1].allowModelCall === false)).toBe(true)
  })
  it('no service-role client ⇒ apply refused before any gate, read or RPC', async () => {
    hasAdminClient.mockReturnValue(false)
    expect(await applyGrammar('ci', CI, input)).toMatchObject({ error: expect.any(String) })
    expect(callApply).not.toHaveBeenCalled()
    expect(assertCanEditCi).not.toHaveBeenCalled()
  })
  it('no API key does not bypass the other gates (report edit denial still refuses)', async () => {
    grammarConfigured.mockReturnValue(false)
    assertCanEditCi.mockResolvedValue({ ok: false, error: 'nope' })
    expect(await applyGrammar('ci', CI, input)).toMatchObject({ error: expect.any(String) })
    expect(callApply).not.toHaveBeenCalled()
  })
  it('switch off ⇒ refused before the gate', async () => {
    getGrammarModes.mockResolvedValue({ ci_review: 'off', uir_review: 'off', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' })
    expect(await applyGrammar('ci', CI, input)).toMatchObject({ error: expect.any(String) })
    expect(callApply).not.toHaveBeenCalled()
  })
})

describe('rejectGrammar', () => {
  it('keyless mutation view ⇒ notConfigured:true (unchecked fields are never shown as clean)', async () => {
    grammarConfigured.mockReturnValue(false)
    buildGrammarReview.mockResolvedValue({ status: 'ready', rev: 3, current: {}, items: [], checkedFields: 0, uncheckedFields: 1, paused: false })
    const r = await rejectGrammar('ci', CI, CHECK)
    expect(r).toMatchObject({ ok: true, data: { view: { status: 'ready', notConfigured: true, uncheckedFields: 1 } } })
  })
  it('with a key the reject view carries no notConfigured flag', async () => {
    buildGrammarReview.mockResolvedValue({ status: 'ready', rev: 3, current: {}, items: [], checkedFields: 0, uncheckedFields: 1, paused: false })
    const r = await rejectGrammar('ci', CI, CHECK)
    expect((r as { data: { view: object } }).data.view).not.toHaveProperty('notConfigured')
  })
  it('records a rejection for a pending check bound to this report', async () => {
    expect(await rejectGrammar('ci', CI, CHECK)).toMatchObject({ ok: true })
    expect(callReject).toHaveBeenCalledWith({ kind: 'ci', reportId: CI, checkId: CHECK, actor: 'u1', expectedRev: 3 })
  })
  it('no API key ⇒ reject STILL works on an existing check, never allowing a model call', async () => {
    grammarConfigured.mockReturnValue(false)
    expect(await rejectGrammar('ci', CI, CHECK)).toMatchObject({ ok: true })
    expect(callReject).toHaveBeenCalledTimes(1)
    expect(buildGrammarReview.mock.calls.every((c) => c[1].allowModelCall === false)).toBe(true)
  })
  it('no service-role client ⇒ reject refused, nothing recorded', async () => {
    hasAdminClient.mockReturnValue(false)
    expect(await rejectGrammar('ci', CI, CHECK)).toMatchObject({ error: expect.any(String) })
    expect(callReject).not.toHaveBeenCalled()
  })
  it('a check from another report ⇒ error', async () => {
    fetchFieldFacts.mockResolvedValue(new Map())
    expect(await rejectGrammar('ci', CI, CHECK)).toMatchObject({ error: expect.any(String) })
    expect(callReject).not.toHaveBeenCalled()
  })
})

describe('rejectGrammar → ai_grammar_reject (2d)', () => {
  it('passes the current rev and the actor to the RPC', async () => {
    const r = await rejectGrammar('ci', CI, CHECK)
    expect(r.ok).toBe(true)
    expect(callReject).toHaveBeenCalledWith({ kind: 'ci', reportId: CI, checkId: CHECK, actor: 'u1', expectedRev: 3 })
  })
  it('conflict from the RPC ⇒ conflict error WITH a fresh view, no audit event', async () => {
    callReject.mockResolvedValueOnce('conflict')
    const r = await rejectGrammar('ci', CI, CHECK)
    expect(r).toMatchObject({ error: expect.stringMatching(/changed/i) })
    expect('view' in r && r.view).toBeTruthy()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('ineligible from the RPC ⇒ no-longer-pending error, no audit event', async () => {
    callReject.mockResolvedValueOnce('ineligible')
    const r = await rejectGrammar('ci', CI, CHECK)
    expect(r).toMatchObject({ error: 'This report is no longer pending review.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('a suggestion no longer pending at pre-read ⇒ conflict WITH a fresh view, RPC not called', async () => {
    fetchFieldFacts.mockResolvedValue(rejectedFacts(CI))
    const r = await rejectGrammar('ci', CI, CHECK)
    expect(r).toMatchObject({ error: expect.stringMatching(/changed/i) })
    expect('view' in r && r.view).toBeTruthy()
    expect(callReject).not.toHaveBeenCalled()
  })
})

describe('applyGrammar empty result after a concurrent rejection (2d)', () => {
  it('rev unchanged but the suggestion is no longer pending ⇒ CONFLICT with a fresh view, not "no longer changeable"', async () => {
    callApply.mockResolvedValueOnce(null)
    // second facts read (after the empty RPC result) shows the check rejected
    fetchFieldFacts.mockResolvedValueOnce(pendingFacts(CI)).mockResolvedValueOnce(rejectedFacts(CI))
    const r = await applyGrammar('ci', CI, { opId: OP, rev: 3, items: [{ checkId: CHECK, finalText: SUGG }] })
    expect(r).toMatchObject({ error: expect.stringMatching(/changed/i) })
    expect((r as { error: string }).error).not.toMatch(/no longer be changed/)
    expect('view' in r && r.view).toBeTruthy()
  })
})

describe('getGrammarHistory — reviewers only, switch on (owner decision 2026-10-05)', () => {
  beforeEach(() => { getAdminAccess.mockResolvedValue({ isSuperAdmin: false, isAdmin: true }) })
  it('a reviewer with the switch on ⇒ history is read', async () => {
    readHistory.mockResolvedValue([{ field: 'what_text' }])
    expect(await getGrammarHistory('ci', CI)).toEqual({ ok: true, data: [{ field: 'what_text' }] })
    expect(assertCanEditCi).toHaveBeenCalledWith(CI)
    expect(readHistory).toHaveBeenCalledWith('ci', CI)
  })
  it('switch Off ⇒ nothing, and neither the gate nor readHistory runs', async () => {
    getGrammarModes.mockResolvedValue({ ci_review: 'off', uir_review: 'off', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' })
    expect(await getGrammarHistory('ci', CI)).toEqual({ ok: true, data: [] })
    expect(assertCanEditCi).not.toHaveBeenCalled()
    expect(readHistory).not.toHaveBeenCalled()
  })
  it('Pilot and not a super admin ⇒ nothing; Pilot + super admin ⇒ read', async () => {
    getGrammarModes.mockResolvedValue({ ci_review: 'pilot', uir_review: 'off', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' })
    expect(await getGrammarHistory('ci', CI)).toEqual({ ok: true, data: [] })
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, isAdmin: true })
    await getGrammarHistory('ci', CI)
    expect(readHistory).toHaveBeenCalledTimes(1)
  })
  it('view-allowed but edit-denied admin (the edit gate refuses) ⇒ nothing', async () => {
    assertCanEditCi.mockResolvedValue({ ok: false, error: 'Your classification does not have edit access to this section' })
    expect(await getGrammarHistory('ci', CI)).toEqual({ ok: true, data: [] })
    expect(readHistory).not.toHaveBeenCalled()
  })
  it('a UIR viewer the UIR gate throws Forbidden for (e.g. a supervisor) ⇒ nothing, not an error', async () => {
    assertCanEditUir.mockRejectedValue(forbiddenErr())
    expect(await getGrammarHistory('uir', UIR)).toEqual({ ok: true, data: [] })
  })
  it('a soft-deleted / invisible report (gate: not found) ⇒ nothing and readHistory (service role) is NOT called', async () => {
    assertCanEditUir.mockResolvedValue({ ok: false, error: 'UIR not found.' })
    expect(await getGrammarHistory('uir', UIR)).toEqual({ ok: true, data: [] })
    expect(readHistory).not.toHaveBeenCalled()
  })
})

const UIR_IN_SCOPE = 'd0000000-0000-4000-8000-0000000000a1'
const UIR_OUT_OF_SCOPE = 'd0000000-0000-4000-8000-0000000000a2'
const saAccess = (over: Record<string, unknown> = {}) => ({ isAdmin: false, isSa: true, storeIds: ['store-a'], detachmentIds: [] as string[], userId: 'u1', roles: ['sa'], employeeId: 'e1', stores: [], ...over })
const mockUirRows = (rows: { id: string; store_id: string | null; detachment_id: string | null }[]) => {
  uirRows = rows.map((r) => ({ ...r, who_text: null, what_text: ORIG, where_text: null, why_text: null, how_text: null, actions_taken: null }))
}

describe('getGrammarPendingCounts', () => {
  beforeEach(() => {
    requireSaOrAdmin.mockResolvedValue(saAccess())
    mockUirRows([{ id: UIR, store_id: 'store-a', detachment_id: null }])
  })
  it('a Forbidden denial from requireSaOrAdmin (supervisor) ⇒ empty counts, not a throw', async () => {
    requireSaOrAdmin.mockRejectedValue(forbiddenErr())
    expect(await getGrammarPendingCounts('uir', [UIR])).toEqual({ ok: true, data: {} })
    expect(fetchFieldFacts).not.toHaveBeenCalled()
  })
  it('a redirect from requireSaOrAdmin still propagates', async () => {
    requireSaOrAdmin.mockRejectedValue(redirectErr())
    await expect(getGrammarPendingCounts('uir', [UIR])).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT/) })
  })
  it('counts pending suggestions per visible UIR', async () => {
    fetchFieldFacts.mockResolvedValue(pendingFacts(UIR))
    expect(await getGrammarPendingCounts('uir', [UIR])).toEqual({ ok: true, data: { [UIR]: 1 } })
  })
  it('an inactive account gets nothing, before requireSaOrAdmin is even consulted', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await getGrammarPendingCounts('uir', [UIR])).toEqual({ ok: true, data: {} })
    expect(requireSaOrAdmin).not.toHaveBeenCalled()
  })
  it('an admin whose classification cannot EDIT reports-sa gets nothing (owner decision 2026-10-05: view-only admins are not reviewers)', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Your classification does not have edit access to this section' })
    expect(await getGrammarPendingCounts('uir', [UIR])).toEqual({ ok: true, data: {} })
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-sa')
    expect(fetchFieldFacts).not.toHaveBeenCalled()
  })
})

describe('getGrammarPendingCounts (2d)', () => {
  beforeEach(() => {
    requireSaOrAdmin.mockResolvedValue(saAccess())
    mockUirRows([{ id: UIR_IN_SCOPE, store_id: 'store-a', detachment_id: null }])
    fetchFieldFacts.mockImplementation(async (_k: string, reqs: { report_id: string }[]) => {
      const m = new Map()
      for (const r of reqs) if (!m.has(r.report_id)) m.set(r.report_id, pendingFacts(r.report_id).get(r.report_id))
      return m
    })
  })
  it('keyless (no ANTHROPIC_API_KEY) still returns existing pending counts', async () => {
    grammarConfigured.mockReturnValue(false)
    hasAdminClient.mockReturnValue(true)
    const r = await getGrammarPendingCounts('uir', [UIR_IN_SCOPE])
    expect(r).toEqual({ ok: true, data: { [UIR_IN_SCOPE]: 1 } })
  })
  it('no service-role client ⇒ empty', async () => {
    hasAdminClient.mockReturnValue(false)
    expect(await getGrammarPendingCounts('uir', [UIR_IN_SCOPE])).toEqual({ ok: true, data: {} })
    expect(fetchFieldFacts).not.toHaveBeenCalled()
  })
  it('an SA who is also a supervisor gets no count for a UIR outside their SA store/detachment scope', async () => {
    requireSaOrAdmin.mockResolvedValue(saAccess({ roles: ['sa', 'supervisor'] }))
    // user-client read returns BOTH rows (the supervisor RLS branch admits the second)
    mockUirRows([{ id: UIR_IN_SCOPE, store_id: 'store-a', detachment_id: null }, { id: UIR_OUT_OF_SCOPE, store_id: 'store-z', detachment_id: 'det-z' }])
    const r = await getGrammarPendingCounts('uir', [UIR_IN_SCOPE, UIR_OUT_OF_SCOPE])
    expect(r).toEqual({ ok: true, data: { [UIR_IN_SCOPE]: 1 } })
  })
})

describe('getGrammarPendingCounts — uir EDIT axis + switch (3c)', () => {
  const ALL_OFF = { ci_review: 'off', uir_review: 'off', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' }
  beforeEach(() => {
    requireSaOrAdmin.mockResolvedValue(saAccess())
    mockUirRows([{ id: UIR_IN_SCOPE, store_id: 'store-a', detachment_id: null }])
    fetchFieldFacts.mockImplementation(async (_k: string, reqs: { report_id: string }[]) => {
      const m = new Map()
      for (const r of reqs) if (!m.has(r.report_id)) m.set(r.report_id, pendingFacts(r.report_id).get(r.report_id))
      return m
    })
  })
  it('VIEW allowed but EDIT denied ⇒ empty, even with the switch on', async () => {
    requireSectionView.mockResolvedValue({ ok: true, access: {} })
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'read-only' })
    expect(await getGrammarPendingCounts('uir', [UIR_IN_SCOPE])).toEqual({ ok: true, data: {} })
  })
  it('EDIT allowed and VIEW irrelevant: counts come back (the view axis is no longer consulted)', async () => {
    requireSectionView.mockResolvedValue({ ok: false, error: 'no view' })
    expect(await getGrammarPendingCounts('uir', [UIR_IN_SCOPE])).toEqual({ ok: true, data: { [UIR_IN_SCOPE]: 1 } })
    expect(requireSectionView).not.toHaveBeenCalled()
  })
  // Three separate cases (each sets up its own mocks). MUTATIONS on modeAllows in lib/ai-grammar/modes.ts:
  //   Off: also admit 'off' -> red; Pilot + non-super: admit pilot for everyone -> red; Pilot + super: never admit pilot -> red.
  it('uir_review OFF ⇒ empty, and the facts are never read (even for a super admin)', async () => {
    getGrammarModes.mockResolvedValue(ALL_OFF)
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, isAdmin: true })
    expect(await getGrammarPendingCounts('uir', [UIR_IN_SCOPE])).toEqual({ ok: true, data: {} })
    expect(fetchFieldFacts).not.toHaveBeenCalled()
  })
  it('uir_review PILOT + a normal (non-super) reviewer ⇒ empty, and the facts are never read', async () => {
    getGrammarModes.mockResolvedValue({ ...ALL_OFF, uir_review: 'pilot' })
    getAdminAccess.mockResolvedValue({ isSuperAdmin: false, isAdmin: true })
    expect(await getGrammarPendingCounts('uir', [UIR_IN_SCOPE])).toEqual({ ok: true, data: {} })
    expect(fetchFieldFacts).not.toHaveBeenCalled()
  })
  it('uir_review PILOT + a super admin ⇒ the counts', async () => {
    getGrammarModes.mockResolvedValue({ ...ALL_OFF, uir_review: 'pilot' })
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, isAdmin: true })
    expect(await getGrammarPendingCounts('uir', [UIR_IN_SCOPE])).toEqual({ ok: true, data: { [UIR_IN_SCOPE]: 1 } })
  })
  it('a supervisor (requireSaOrAdmin throws Forbidden) ⇒ empty and the edit gate is not even needed', async () => {
    requireSaOrAdmin.mockRejectedValue(forbiddenErr())
    expect(await getGrammarPendingCounts('uir', [UIR_IN_SCOPE])).toEqual({ ok: true, data: {} })
    expect(requireSectionEdit).not.toHaveBeenCalled()
  })
  it('only the first PENDING_COUNT_MAX_IDS (50) ids are read', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `d0000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    await getGrammarPendingCounts('uir', ids)
    expect(lastQuery?.inIds).toHaveLength(50)
  })
})

describe('getGrammarHistory — uir reviewers only (3c, owner decision 7)', () => {
  beforeEach(() => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: false, isAdmin: true })
    assertCanEditUir.mockResolvedValue({ ok: true, access: {}, row: { store_id: 's', detachment_id: null, review_status: 'pending', narrative_rev: 2 } })
  })
  it('a reviewer with uir_review on ⇒ history is read through assertCanEditUir', async () => {
    readHistory.mockResolvedValue([{ field: 'what_text' }])
    expect(await getGrammarHistory('uir', UIR)).toEqual({ ok: true, data: [{ field: 'what_text' }] })
    expect(assertCanEditUir).toHaveBeenCalledWith(UIR)
    expect(readHistory).toHaveBeenCalledWith('uir', UIR)
  })
  it('uir_review Off ⇒ nothing and neither the gate nor readHistory runs', async () => {
    getGrammarModes.mockResolvedValue({ ci_review: 'on', uir_review: 'off', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' })
    expect(await getGrammarHistory('uir', UIR)).toEqual({ ok: true, data: [] })
    expect(assertCanEditUir).not.toHaveBeenCalled()
    expect(readHistory).not.toHaveBeenCalled()
  })
  it('Pilot and not a super admin ⇒ nothing; Pilot + super admin ⇒ read', async () => {
    getGrammarModes.mockResolvedValue({ ci_review: 'on', uir_review: 'pilot', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' })
    expect(await getGrammarHistory('uir', UIR)).toEqual({ ok: true, data: [] })
    expect(readHistory).not.toHaveBeenCalled()
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, isAdmin: true })
    await getGrammarHistory('uir', UIR)
    expect(readHistory).toHaveBeenCalledTimes(1)
  })
  it('view-allowed but edit-denied admin (the UIR edit gate refuses) ⇒ nothing, readHistory (service role) NOT called', async () => {
    assertCanEditUir.mockResolvedValue({ ok: false, error: 'Your classification does not have edit access to this section' })
    expect(await getGrammarHistory('uir', UIR)).toEqual({ ok: true, data: [] })
    expect(readHistory).not.toHaveBeenCalled()
  })
})

describe('getGrammarPendingCounts — ci (3a)', () => {
  const CALLER = 'u1' // the userId the file's top-level beforeEach gives assertActiveAccount
  const CI_MINE = 'c0000000-0000-4000-8000-000000000001'
  const CI_ASSIGNED = 'c0000000-0000-4000-8000-000000000002'
  const CI_SHARED = 'c0000000-0000-4000-8000-000000000003' // RLS-visible via shared audience; not reviewable
  const ALL_OFF_MODES = { ci_review: 'off', uir_review: 'off', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' }
  const mockCiRows = (rows: { id: string; submitted_by: string; assigned_to: string | null; what_text: string }[]) => {
    ciRows = rows.map((r) => ({ ...r, who_text: null, where_text: null, why_text: null, how_text: null, actions_taken: null }))
  }
  // Multi-id facts helper: one pending suggestion per requested report id.
  const pendingFactsFor = (_ids: string[]) => {
    fetchFieldFacts.mockImplementation(async (_k: string, reqs: { report_id: string }[]) => {
      const m = new Map()
      for (const r of reqs) if (!m.has(r.report_id)) m.set(r.report_id, pendingFacts(r.report_id).get(r.report_id))
      return m
    })
  }
  const lastCiQuery = () => lastQuery
  beforeEach(() => {
    getGrammarModes.mockResolvedValue({ ...ALL_OFF_MODES, ci_review: 'on' })
    getAdminAccess.mockResolvedValue({ userId: CALLER, roles: ['sa'], isAdmin: false, isSuperAdmin: false })
    mockCiRows([
      { id: CI_MINE, submitted_by: CALLER, assigned_to: null, what_text: ORIG },
      { id: CI_ASSIGNED, submitted_by: 'someone', assigned_to: CALLER, what_text: ORIG },
      { id: CI_SHARED, submitted_by: 'someone', assigned_to: 'other', what_text: ORIG },
    ])
    pendingFactsFor([CI_MINE, CI_ASSIGNED, CI_SHARED]) // one pending suggestion each
  })
  it('counts only rows the caller could review (submitter / assignee)', async () => {
    const r = await getGrammarPendingCounts('ci', [CI_MINE, CI_ASSIGNED, CI_SHARED])
    expect(r).toEqual({ ok: true, data: { [CI_MINE]: 1, [CI_ASSIGNED]: 1 } })
  })
  it('an admin gets every RLS-visible row', async () => {
    getAdminAccess.mockResolvedValue({ userId: CALLER, roles: ['admin'], isAdmin: true, isSuperAdmin: false })
    const r = await getGrammarPendingCounts('ci', [CI_MINE, CI_ASSIGNED, CI_SHARED])
    expect(Object.keys((r as { data: Record<string, number> }).data).sort()).toEqual([CI_MINE, CI_ASSIGNED, CI_SHARED].sort())
  })
  // assertCanEditCi uses isAdminRole(profile.roles): admin, super_admin AND
  // department_manager — not the legacy getAdminAccess().isAdmin flag
  // (roles.includes('admin') only). Mirror the real gate exactly.
  it.each([
    ['super_admin only', ['super_admin'], true],
    ['department_manager only', ['department_manager'], false],
  ])('a %s caller (no "admin" role) gets every RLS-visible row', async (_n, roles, isSuperAdmin) => {
    getAdminAccess.mockResolvedValue({ userId: CALLER, roles, isAdmin: false, isSuperAdmin })
    const r = await getGrammarPendingCounts('ci', [CI_MINE, CI_ASSIGNED, CI_SHARED])
    expect(Object.keys((r as { data: Record<string, number> }).data).sort()).toEqual([CI_MINE, CI_ASSIGNED, CI_SHARED].sort())
  })
  it('a supervisor assignee (requireSaOrAdmin would refuse) still gets a count — the gate mirrors assertCanEditCi', async () => {
    requireSaOrAdmin.mockRejectedValue(forbiddenErr())
    const r = await getGrammarPendingCounts('ci', [CI_ASSIGNED])
    expect(r).toEqual({ ok: true, data: { [CI_ASSIGNED]: 1 } })
    expect(requireSaOrAdmin).not.toHaveBeenCalled()
  })
  it('reads only live, resolved CIs (the eligible state), for the requested ids', async () => {
    await getGrammarPendingCounts('ci', [CI_MINE])
    expect(lastCiQuery()).toMatchObject({ table: 'sa_critical_incidents', inIds: [CI_MINE], isNull: ['deleted_at'], eqs: [['status', 'resolved']] })
    expect(lastCiQuery()?.select).toContain('submitted_by')
    expect(lastCiQuery()?.select).toContain('assigned_to')
  })
  it('ci_review off ⇒ empty; pilot ⇒ empty for a non-super-admin', async () => {
    getGrammarModes.mockResolvedValue({ ...ALL_OFF_MODES, ci_review: 'off' })
    expect(await getGrammarPendingCounts('ci', [CI_MINE])).toEqual({ ok: true, data: {} })
    getGrammarModes.mockResolvedValue({ ...ALL_OFF_MODES, ci_review: 'pilot' })
    expect(await getGrammarPendingCounts('ci', [CI_MINE])).toEqual({ ok: true, data: {} })
  })
  it('pilot ⇒ counts for a super admin', async () => {
    getGrammarModes.mockResolvedValue({ ...ALL_OFF_MODES, ci_review: 'pilot' })
    getAdminAccess.mockResolvedValue({ userId: CALLER, roles: ['super_admin'], isAdmin: false, isSuperAdmin: true })
    const r = await getGrammarPendingCounts('ci', [CI_MINE])
    expect(r).toEqual({ ok: true, data: { [CI_MINE]: 1 } })
  })
  it('view allowed but EDIT denied (a view-only admin, switch on) ⇒ empty (owner decision 2026-10-05)', async () => {
    getAdminAccess.mockResolvedValue({ userId: CALLER, roles: ['admin'], isAdmin: true, isSuperAdmin: false })
    requireSectionView.mockResolvedValue({ ok: true, access: {} })
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Your classification does not have edit access to this section' })
    expect(await getGrammarPendingCounts('ci', [CI_MINE, CI_ASSIGNED, CI_SHARED])).toEqual({ ok: true, data: {} })
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-sa')
  })
  it('an inactive account gets nothing, before the edit gate is consulted', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await getGrammarPendingCounts('ci', [CI_MINE])).toEqual({ ok: true, data: {} })
    expect(requireSectionEdit).not.toHaveBeenCalled()
  })
  it('no service-role client ⇒ empty, nothing read', async () => {
    hasAdminClient.mockReturnValue(false)
    expect(await getGrammarPendingCounts('ci', [CI_MINE])).toEqual({ ok: true, data: {} })
    expect(fetchFieldFacts).not.toHaveBeenCalled()
  })
  it('an unknown kind is still refused', async () => {
    expect(await getGrammarPendingCounts('ias', [CI_MINE])).toEqual({ error: 'Unknown report.' })
  })
})

describe('rate limits (paid model call / writes are throttled per user)', () => {
  const input = { opId: OP, rev: 3, items: [{ checkId: CHECK, finalText: SUGG }] }
  const blocked = () => gate.mockResolvedValue({ allowed: false, retryAfter: 7, limit: 1 })
  it('getGrammarReview: over the limit => refused before the switch, report gate, reservation or model call', async () => {
    blocked()
    const v = await getGrammarReview('ci', CI)
    expect(v).toEqual({ status: 'error', message: 'slow down (ai_grammar_review)' })
    expect(gate).toHaveBeenCalledWith('ai_grammar_review', 'user:u1', expect.objectContaining({ userId: 'u1' }))
    expect(getGrammarModes).not.toHaveBeenCalled()
    expect(assertCanEditCi).not.toHaveBeenCalled()
    expect(buildGrammarReview).not.toHaveBeenCalled()
  })
  it('applyGrammar: over the limit => refused before the apply RPC / op lookup', async () => {
    blocked()
    const r = await applyGrammar('uir', UIR, input)
    expect(r).toEqual({ error: 'slow down (ai_grammar_write)' })
    expect(gate).toHaveBeenCalledWith('ai_grammar_write', 'user:u1', expect.anything())
    expect(findApplyOp).not.toHaveBeenCalled()
    expect(callApply).not.toHaveBeenCalled()
  })
  it('rejectGrammar: over the limit => refused before any rejection is written', async () => {
    blocked()
    const r = await rejectGrammar('uir', UIR, CHECK)
    expect(r).toEqual({ error: 'slow down (ai_grammar_write)' })
    expect(gate).toHaveBeenCalledWith('ai_grammar_write', 'user:u1', expect.anything())
    expect(callReject).not.toHaveBeenCalled()
  })
})

describe('signed out is an error, not a denial (check-again follow-up)', () => {
  const SIGNED_OUT = 'Your session has expired. Reload the page to sign in again.'
  const input = { opId: OP, rev: 3, items: [{ checkId: CHECK, finalText: SUGG }] }
  const signedOut = () => assertActiveAccount.mockResolvedValue({ ok: false, error: 'Not authenticated.', reason: 'signed_out' })
  it('getGrammarReview: no session ⇒ an error view flagged signedOut (never hidden), before any switch is read', async () => {
    signedOut()
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'error', message: SIGNED_OUT, signedOut: true })
    expect(getGrammarModes).not.toHaveBeenCalled()
    expect(buildGrammarReview).not.toHaveBeenCalled()
  })
  it('getGrammarReview: an inactive account is still hidden (reason inactive, or no reason at all)', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'Your account is not active.', reason: 'inactive' })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'hidden' })
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'hidden' })
  })
  it('getGrammarReview: an UNAVAILABLE account check is a recoverable error view, never hidden and never signedOut', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: "Couldn't check your account — try again.", reason: 'unavailable' })
    expect(await getGrammarReview('ci', CI)).toEqual({ status: 'error', message: "Couldn't check your account — try again." })
    expect(getGrammarModes).not.toHaveBeenCalled()
  })
  it('getGrammarReview: after an unavailable check, a later SUCCESSFUL check shows the panel (the blip is not latched to hidden)', async () => {
    assertActiveAccount.mockResolvedValueOnce({ ok: false, error: "Couldn't check your account — try again.", reason: 'unavailable' })
    expect(await getGrammarReview('ci', CI)).toMatchObject({ status: 'error' })
    // beforeEach's default: assertActiveAccount resolves ok for u1 again
    const second = await getGrammarReview('ci', CI)
    expect(second).not.toEqual({ status: 'hidden' })
    expect(second).not.toMatchObject({ status: 'error' })
    expect(getGrammarModes).toHaveBeenCalled()
  })
  it('applyGrammar / rejectGrammar: no session ⇒ the session-expired sentence, nothing written', async () => {
    signedOut()
    expect(await applyGrammar('ci', CI, input)).toEqual({ error: SIGNED_OUT })
    expect(await rejectGrammar('ci', CI, CHECK)).toEqual({ error: SIGNED_OUT })
    expect(callApply).not.toHaveBeenCalled()
    expect(callReject).not.toHaveBeenCalled()
  })
  it('applyGrammar / rejectGrammar: an inactive account keeps its own wording, not the session sentence', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'Your account is not active.', reason: 'inactive' })
    expect(await applyGrammar('ci', CI, input)).toEqual({ error: 'Your account is not active.' })
    expect(await rejectGrammar('ci', CI, CHECK)).toEqual({ error: 'Your account is not active.' })
  })
  it('the other assertActiveAccount callers in this file are unchanged: signed out is still { ok: true, data: {} } for pending counts', async () => {
    signedOut()
    expect(await getGrammarPendingCounts('ci', [CI])).toEqual({ ok: true, data: {} })
  })
})
