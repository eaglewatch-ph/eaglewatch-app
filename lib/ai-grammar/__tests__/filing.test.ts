import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}

vi.mock('@/lib/reports/filing-gates', () => ({
  gateCiFiling: vi.fn(async () => (s.gate ?? { ok: true, userId: 'u1', employeeId: 'e1' })),
  gateGuardUirFiling: vi.fn(async () => (s.gate ?? { ok: true, userId: 'u1', employeeId: 'e1' })),
  gateGuardUirResubmit: vi.fn(async () => (s.gate ?? { ok: true, userId: 'u1' })),
  gateIasSave: vi.fn(async () => (s.gate ?? { ok: true })),
  gateIasIncidentEdit: vi.fn(async () => (s.gate ?? { ok: true })),
  gateInspectionFiling: vi.fn(async () => (s.gate ?? { ok: true, userId: 'u1', employeeId: 'e1' })),
  gateInspectionEdit: vi.fn(async () => (s.gate ?? { ok: true })),
  gateDarAdmin: vi.fn(async () => (s.gate ?? { ok: true })),
  gateDarSupervisor: vi.fn(async () => (s.gate ?? { ok: true, access: {} })),
}))
vi.mock('@/lib/dtr-scope', () => ({ periodLockState: vi.fn(async () => (s.periodLock ?? (s.periodClosed ? 'closed' : 'open'))) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { roles: (s.profileRoles as string[] | undefined) ?? [] }, error: null }) }) }) }),
  })),
}))
vi.mock('../active', () => ({ assertActiveAccount: vi.fn(async () => (s.active ?? { ok: true, userId: 'u1' })) }))
vi.mock('../settings', () => ({
  getGrammarModes: vi.fn(async () => (s.modes ?? { uir_filing: 'on' })),
  // grammarConfigured() is SYNCHRONOUS in the live 2b module.
  grammarConfigured: vi.fn(() => (s.configured ?? true)),
  getBudgetState: vi.fn(async () => (s.budget ?? { capUsd: 50, spendUsd: 0, filingPaused: false, reviewPaused: false, unavailable: false })),
}))
vi.mock('../budget', () => ({ reserveRuns: vi.fn(async () => (s.reserve ?? { status: 'reserved', runIds: ['run-1'] })) }))
vi.mock('../store', () => ({ insertChecks: vi.fn(async () => {}), finalizeRun: vi.fn(async () => {}) }))
// No real Anthropic call can happen: the transport is mocked wholesale.
vi.mock('../claude', () => ({ callModelRaw: vi.fn(async () => (s.raw ?? {
  ok: true, stopReason: 'end_turn', latencyMs: 5,
  usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 },
  text: JSON.stringify({ segments: [{ key: 'what_text', text: 'The guard was seen sleeping.', categories: ['grammar'] }] }),
})) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => (s.rateLimit ?? { allowed: true })),
  rateLimitError: vi.fn(() => ({ error: 'rate_limit_exceeded' })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => (s.access ?? { isSuperAdmin: false })) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => (s.adminClient ?? true)),
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'ai_grammar_pilot_testers') {
        return { select: () => ({ eq: (_col: string, id: string) => ({ maybeSingle: async () => ({ data: (s.testerRow as { user_id?: string } | null | undefined)?.user_id === id ? s.testerRow : null, error: null }) }) }) }
      }
      if (table === 'ai_grammar_filing_tokens') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: (s.tokenRow as unknown) ?? null, error: (s.tokenLookupError as unknown) ?? null }),
            }),
          }),
        }
      }
      return {
        select: () => ({
          eq: () => ({
            eq: async () => ({ data: (s.existingChecks as unknown[]) ?? [], error: s.existingChecksError ?? null }),
          }),
        }),
      }
    },
  }),
}))

beforeEach(() => { vi.clearAllMocks(); for (const k of Object.keys(s)) delete s[k] })

import { checkFilingGrammar } from '../filing'

const baseInput = {
  kind: 'uir' as const, surface: 'uir-submit' as const, filingToken: '00000000-0000-0000-0000-000000000001',
  context: {}, segments: [{ field: 'what_text', text: 'guard seen asleep' }],
}

describe('checkFilingGrammar', () => {
  it('hidden when inactive account', async () => {
    s.active = { ok: false, error: 'inactive' }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'hidden' })
  })
  it('hidden when the surface gate denies', async () => {
    s.gate = { ok: false, error: 'nope' }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'hidden' })
  })
  it('hidden when the surface gate throws (a redirect must never hijack navigation)', async () => {
    const { gateGuardUirFiling } = await import('@/lib/reports/filing-gates')
    ;(gateGuardUirFiling as any).mockRejectedValueOnce(new Error('NEXT_REDIRECT'))
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'hidden' })
  })
  it('hidden when the switch is off', async () => {
    s.modes = { uir_filing: 'off' }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'hidden' })
  })
  it('hidden when the switch is off EVEN for a super admin', async () => {
    s.modes = { uir_filing: 'off' }; s.access = { isSuperAdmin: true }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'hidden' })
  })
  it('hidden in pilot mode for a non-super-admin', async () => {
    s.modes = { uir_filing: 'pilot' }; s.access = { isSuperAdmin: false }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'hidden' })
  })
  // #2546: a guard (never a super admin) must be able to run the UIR filing pilot once an admin lists them.
  it('ready in pilot mode for an active non-super-admin on the pilot-tester list', async () => {
    s.modes = { uir_filing: 'pilot' }; s.access = { userId: 'u1', isSuperAdmin: false, isActive: true }; s.testerRow = { user_id: 'u1' }
    expect((await checkFilingGrammar(baseInput)).status).toBe('ready')
  })
  it('hidden in pilot mode for an active non-super-admin who is NOT on the pilot-tester list', async () => {
    s.modes = { uir_filing: 'pilot' }; s.access = { userId: 'u1', isSuperAdmin: false, isActive: true }; s.testerRow = null
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'hidden' })
  })
  it('a pilot tester still gets nothing when the switch is off', async () => {
    s.modes = { uir_filing: 'off' }; s.access = { userId: 'u1', isSuperAdmin: false, isActive: true }; s.testerRow = { user_id: 'u1' }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'hidden' })
  })
  it('ready in pilot mode for a super admin', async () => {
    s.modes = { uir_filing: 'pilot' }; s.access = { isSuperAdmin: true }
    const r = await checkFilingGrammar(baseInput)
    expect(r.status).toBe('ready')
  })
  it('not_configured when the API key is absent and there is nothing cached', async () => {
    const { reserveRuns } = await import('../budget')
    const { callModelRaw } = await import('../claude')
    s.configured = false
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'not_configured' })
    expect(reserveRuns).not.toHaveBeenCalled()
    expect(callModelRaw).not.toHaveBeenCalled()
  })
  it('not_configured when the service-role client is absent (fully not configured)', async () => {
    const { reserveRuns } = await import('../budget')
    s.adminClient = false
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'not_configured' })
    expect(reserveRuns).not.toHaveBeenCalled()
  })
  it('keyless but already cached: existing suggestions still come back (no new model call)', async () => {
    const { callModelRaw } = await import('../claude')
    const { textHash } = await import('../hash')
    s.configured = false
    s.existingChecks = [{ field: 'what_text', row_key: null, source_hash: textHash('guard seen asleep') }]
    const r = await checkFilingGrammar(baseInput)
    expect(r.status).toBe('ready')
    expect(callModelRaw).not.toHaveBeenCalled()
  })
  it('paused when the filing budget is exhausted', async () => {
    const { callModelRaw } = await import('../claude')
    s.budget = { capUsd: 50, spendUsd: 40, filingPaused: true, reviewPaused: false, unavailable: false }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'paused' })
    expect(callModelRaw).not.toHaveBeenCalled()
  })
  it('paused (fail-closed) when the budget read is unavailable', async () => {
    const { callModelRaw } = await import('../claude')
    s.budget = { capUsd: 0, spendUsd: 0, filingPaused: true, reviewPaused: true, unavailable: true }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'paused' })
    expect(callModelRaw).not.toHaveBeenCalled()
  })
  it('filingPaused only skips the MODEL CALL: an already-cached filing check is still returned', async () => {
    const { callModelRaw } = await import('../claude')
    const { reserveRuns } = await import('../budget')
    const { textHash } = await import('../hash')
    s.budget = { capUsd: 50, spendUsd: 40, filingPaused: true, reviewPaused: false, unavailable: false }
    s.existingChecks = [{ field: 'what_text', row_key: null, source_hash: textHash('guard seen asleep') }]
    const r = await checkFilingGrammar(baseInput)
    expect(r.status).toBe('ready')
    expect(callModelRaw).not.toHaveBeenCalled()
    expect(reserveRuns).not.toHaveBeenCalled()
  })
  describe('partial cache: existing suggestions stay usable when no NEW call is possible', () => {
    const twoSegs = {
      ...baseInput,
      segments: [{ field: 'what_text', text: 'guard seen asleep' }, { field: 'how_text', text: 'nag roving duty' }],
    }
    async function cacheOne() {
      const { textHash } = await import('../hash')
      s.existingChecks = [{ id: 'c1', field: 'what_text', row_key: null, source_hash: textHash('guard seen asleep'), original_text: 'guard seen asleep', suggested_text: 'The guard was seen sleeping.', categories: ['grammar'], drift_flags: [] }]
    }
    it('keyless: returns ready with the cached item + notConfigured flag', async () => {
      const { callModelRaw } = await import('../claude')
      await cacheOne(); s.configured = false
      const r = await checkFilingGrammar(twoSegs) as any
      expect(r.status).toBe('ready')
      expect(r.notConfigured).toBe(true)
      expect(r.items).toHaveLength(1)
      expect(r.items[0].field).toBe('what_text')
      expect(callModelRaw).not.toHaveBeenCalled()
    })
    it('paused: returns ready with the cached item + paused flag', async () => {
      const { callModelRaw } = await import('../claude')
      await cacheOne()
      s.budget = { capUsd: 50, spendUsd: 40, filingPaused: true, reviewPaused: false, unavailable: false }
      const r = await checkFilingGrammar(twoSegs) as any
      expect(r.status).toBe('ready')
      expect(r.paused).toBe(true)
      expect(r.items).toHaveLength(1)
      expect(callModelRaw).not.toHaveBeenCalled()
    })
    it('reserveRuns refusing with a partial cache also keeps the cached item', async () => {
      await cacheOne(); s.reserve = { status: 'paused' }
      const r = await checkFilingGrammar(twoSegs) as any
      expect(r).toMatchObject({ status: 'ready', paused: true })
      expect(r.items).toHaveLength(1)
    })
  })
  it('paused when reserveRuns itself refuses', async () => {
    s.reserve = { status: 'paused' }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'paused' })
  })
  it('limited by rate limit, and reserves / calls / reads budget for nothing', async () => {
    const { reserveRuns } = await import('../budget')
    const { callModelRaw } = await import('../claude')
    const { getBudgetState, getGrammarModes } = await import('../settings')
    s.rateLimit = { allowed: false, retryAfter: 60 }
    const r = await checkFilingGrammar(baseInput)
    expect(r).toEqual({ status: 'limited' })
    expect(reserveRuns).not.toHaveBeenCalled()
    expect(callModelRaw).not.toHaveBeenCalled()
    // Mirrors the review path (gateReportInner): the per-user rate limit runs
    // right after the active-account check, before the switch/budget reads.
    expect(getGrammarModes).not.toHaveBeenCalled()
    expect(getBudgetState).not.toHaveBeenCalled()
  })
  it('the rate limit is keyed per user on the ai_grammar_filing bucket', async () => {
    const { gate } = await import('@/lib/rate-limit/wrap')
    await checkFilingGrammar(baseInput)
    expect(gate).toHaveBeenCalledWith('ai_grammar_filing', 'user:u1', expect.objectContaining({ userId: 'u1' }))
  })
  it('an inactive account is refused BEFORE the rate limit is touched', async () => {
    const { gate } = await import('@/lib/rate-limit/wrap')
    s.active = { ok: false, error: 'inactive' }
    await checkFilingGrammar(baseInput)
    expect(gate).not.toHaveBeenCalled()
  })
  it('cache hit: every segment already has a filing check for its current text ⇒ no model call, nothing reserved', async () => {
    const { reserveRuns } = await import('../budget')
    const { callModelRaw } = await import('../claude')
    const { textHash } = await import('../hash')
    s.existingChecks = [{ field: 'what_text', row_key: null, source_hash: textHash('guard seen asleep') }]
    const r = await checkFilingGrammar(baseInput)
    expect(reserveRuns).not.toHaveBeenCalled()
    expect(callModelRaw).not.toHaveBeenCalled()
    expect(r.status).toBe('ready')
  })
  it('a RECORDED (already-filed) token returns error, with no cached suggestions and no reservation', async () => {
    const { reserveRuns } = await import('../budget')
    const { callModelRaw } = await import('../claude')
    s.tokenRow = { token: baseInput.filingToken }
    const { textHash } = await import('../hash')
    s.existingChecks = [{ field: 'what_text', row_key: null, source_hash: textHash('guard seen asleep') }]
    const r = await checkFilingGrammar(baseInput)
    expect(r).toEqual({ status: 'error' })
    expect(reserveRuns).not.toHaveBeenCalled()
    expect(callModelRaw).not.toHaveBeenCalled()
  })
  it('a failed token-recorded lookup also returns error, not a silent fall-through to the cache', async () => {
    const { reserveRuns } = await import('../budget')
    s.tokenLookupError = { message: 'db down' }
    const r = await checkFilingGrammar(baseInput)
    expect(r).toEqual({ status: 'error' })
    expect(reserveRuns).not.toHaveBeenCalled()
  })
  // The transport picks the API key by kind (ANTHROPIC_API_KEY_UIR for uir, the main key otherwise).
  // MUTATION: drop `kind: input.kind` from the callModelRaw params -> both rows are red.
  it.each([
    ['uir-submit', 'uir', {}],
    ['uir-resubmit', 'uir', { reportId: '00000000-0000-4000-8000-000000000002' }],
    ['ci-submit', 'ci', {}],
  ] as const)('%s passes kind %s to callModelRaw', async (surface, kind, context) => {
    const { callModelRaw } = await import('../claude')
    s.modes = { [`${kind}_filing`]: 'on' }
    await checkFilingGrammar({ ...baseInput, surface, kind, context } as any)
    expect(callModelRaw).toHaveBeenCalledTimes(1)
    expect(callModelRaw).toHaveBeenCalledWith(expect.objectContaining({ kind }))
  })
  it('ready with a suggestion on a genuine model call', async () => {
    const r = await checkFilingGrammar(baseInput)
    expect(r.status).toBe('ready')
  })
  it('error on a refusal (usage present ⇒ priced from usage, cost not uncertain), and finalizes the run', async () => {
    s.raw = { ok: false, outcome: 'refused', errorCode: 'refusal:cyber', billing: 'uncertain', usage: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, latencyMs: 5 }
    const { finalizeRun } = await import('../store')
    const r = await checkFilingGrammar(baseInput)
    expect(r).toEqual({ status: 'error' })
    expect(finalizeRun).toHaveBeenCalledWith('run-1', expect.any(String), expect.objectContaining({ outcome: 'refused', costUncertain: false }))
  })
  it('records the key the call used on the run: a UIR filing with a UIR key ⇒ "uir", with none ⇒ "main", a ci filing ⇒ "main"', async () => {
    const { finalizeRun } = await import('../store')
    const fin = finalizeRun as any
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
    await checkFilingGrammar(baseInput)
    expect(fin).toHaveBeenLastCalledWith('run-1', expect.any(String), expect.objectContaining({ outcome: 'ok', apiKey: 'uir' }))
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
    await checkFilingGrammar(baseInput)
    expect(fin).toHaveBeenLastCalledWith('run-1', expect.any(String), expect.objectContaining({ apiKey: 'main' }))
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
    await checkFilingGrammar({ ...baseInput, kind: 'ci', surface: 'ci-submit' } as any)
    expect(fin).toHaveBeenLastCalledWith('run-1', expect.any(String), expect.objectContaining({ apiKey: 'main' }))
    vi.unstubAllEnvs()
  })
  it('hands the key to the reservation (written right after reserving): uir with a UIR key, main when the UIR key is unset or for a ci filing', async () => {
    const { reserveRuns } = await import('../budget')
    const res = reserveRuns as any
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
    await checkFilingGrammar(baseInput)
    expect(res).toHaveBeenLastCalledWith('filing', expect.anything(), [expect.objectContaining({ apiKey: 'uir' })])
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
    await checkFilingGrammar(baseInput)
    expect(res).toHaveBeenLastCalledWith('filing', expect.anything(), [expect.objectContaining({ apiKey: 'main' })])
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', 'sk-ant-test-uir')
    await checkFilingGrammar({ ...baseInput, kind: 'ci', surface: 'ci-submit' } as any)
    expect(res).toHaveBeenLastCalledWith('filing', expect.anything(), [expect.objectContaining({ apiKey: 'main' })])
    vi.unstubAllEnvs()
  })
  it('live filing finalises ONE run per request with alerts on (skipAlerts left unset)', async () => {
    const { finalizeRun } = await import('../store')
    await checkFilingGrammar(baseInput)
    expect((finalizeRun as any).mock.calls[0]).toHaveLength(3)
  })
  it('invalid JSON from the model finalises the run as error/invalid_json (no stranded pending run)', async () => {
    s.raw = { ok: true, stopReason: 'end_turn', latencyMs: 5, usage: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, text: 'not json' }
    const { finalizeRun } = await import('../store')
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'error' })
    expect(finalizeRun).toHaveBeenCalledTimes(1)
    expect(finalizeRun).toHaveBeenCalledWith('run-1', expect.any(String), expect.objectContaining({ outcome: 'error', errorCode: 'invalid_json' }))
  })
  it('a validator reject finalises the run as error/invalid_output (no stranded pending run)', async () => {
    s.raw = { ok: true, stopReason: 'end_turn', latencyMs: 5, usage: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, text: JSON.stringify({ segments: [{ key: 'wrong_key', text: 'x', categories: [] }] }) }
    const { finalizeRun } = await import('../store')
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'error' })
    expect(finalizeRun).toHaveBeenCalledTimes(1)
    expect(finalizeRun).toHaveBeenCalledWith('run-1', expect.any(String), expect.objectContaining({ outcome: 'error', errorCode: 'invalid_output' }))
  })
  it('a timeout keeps the reserved estimate (cost uncertain, billing "uncertain" + usage null); a refusal does not', async () => {
    s.raw = { ok: false, outcome: 'error', errorCode: 'timeout', billing: 'uncertain', usage: null, latencyMs: 25_000 }
    const { finalizeRun } = await import('../store')
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'error' })
    expect(finalizeRun).toHaveBeenLastCalledWith('run-1', expect.any(String), expect.objectContaining({ outcome: 'error', costUncertain: true }))
  })
  it('a proven-unbilled 4xx (billing "none", usage null) is never cost-uncertain — contract-v2 item 1', async () => {
    s.raw = { ok: false, outcome: 'error', errorCode: 'bad_request', billing: 'none', usage: null, latencyMs: 5 }
    const { finalizeRun } = await import('../store')
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'error' })
    expect(finalizeRun).toHaveBeenLastCalledWith('run-1', expect.any(String), expect.objectContaining({ costUncertain: false }))
  })
  it('error, and drops nothing extra, when the model returns an unexpected key', async () => {
    s.raw = { ok: true, stopReason: 'end_turn', latencyMs: 5, usage: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, text: JSON.stringify({ segments: [{ key: 'wrong_key', text: 'x', categories: [] }] }) }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'error' })
  })
  it('P2-7: finalizes the run from known usage even when insertChecks then throws, and returns error rather than rejecting', async () => {
    const { insertChecks, finalizeRun } = await import('../store')
    ;(insertChecks as any).mockRejectedValueOnce(new Error('insert failed'))
    const r = await checkFilingGrammar(baseInput)
    expect(r).toEqual({ status: 'error' })
    expect(finalizeRun).toHaveBeenCalledWith('run-1', expect.any(String), expect.objectContaining({ outcome: 'ok' }))
  })
  it('P2-7: a cache-lookup error stops with status error (never treats every segment as uncached)', async () => {
    const { reserveRuns } = await import('../budget')
    s.existingChecksError = { message: 'db down' }
    expect(await checkFilingGrammar(baseInput)).toEqual({ status: 'error' })
    expect(reserveRuns).not.toHaveBeenCalled()
  })

  describe('P1-2: the discriminated surface/kind/context/field schema', () => {
    it('rejects a caller-chosen kind that does not match the surface', async () => {
      const r = await checkFilingGrammar({ ...baseInput, kind: 'ias' as any, surface: 'uir-submit' })
      expect(r).toEqual({ status: 'error' })
    })
    it('rejects a field not on the surface\'s kind (e.g. a ci-only field on uir)', async () => {
      const r = await checkFilingGrammar({ ...baseInput, segments: [{ field: 'investigation_result', text: 'x'.repeat(10) }] })
      expect(r).toEqual({ status: 'error' })
    })
    it('rejects duplicate segment keys', async () => {
      const r = await checkFilingGrammar({
        ...baseInput,
        segments: [{ field: 'what_text', text: 'guard seen asleep' }, { field: 'what_text', text: 'guard seen asleep again' }],
      })
      expect(r).toEqual({ status: 'error' })
    })
    it('rejects an oversized segment instead of silently truncating it', async () => {
      const { callModelRaw } = await import('../claude')
      const r = await checkFilingGrammar({ ...baseInput, segments: [{ field: 'what_text', text: 'x'.repeat(20_001) }] })
      expect(r).toEqual({ status: 'error' })
      expect(callModelRaw).not.toHaveBeenCalled()
    })
    it('rejects a row key on a surface/field that takes none', async () => {
      const r = await checkFilingGrammar({ ...baseInput, segments: [{ field: 'what_text', rowKey: 'DS', text: 'guard seen asleep' }] })
      expect(r).toEqual({ status: 'error' })
    })
    it('rejects a malformed DAR entry row key (must be <post_id uuid>:DS|NS)', async () => {
      const r = await checkFilingGrammar({
        kind: 'dar', surface: 'dar-supervisor',
        filingToken: '00000000-0000-0000-0000-0000000000d1', context: { detachmentId: 'd4000000-0000-0000-0000-000000000001', date: '2026-09-28' },
        segments: [{ field: 'entry_notes', rowKey: 'not-a-uuid:DS', text: 'sample note here' }],
      })
      expect(r).toEqual({ status: 'error' })
    })
    it('accepts a well-formed DAR handover row key (DS/NS only, no post_id)', async () => {
      s.modes = { dar_filing: 'on' }
      s.raw = {
        ok: true, stopReason: 'end_turn', latencyMs: 5,
        usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 },
        text: JSON.stringify({ segments: [{ key: 'handover_notes:DS', text: 'Sample handover note.', categories: ['grammar'] }] }),
      }
      const r = await checkFilingGrammar({
        kind: 'dar', surface: 'dar-supervisor',
        filingToken: '00000000-0000-0000-0000-0000000000d2', context: { detachmentId: 'd4000000-0000-0000-0000-000000000001', date: '2026-09-28' },
        segments: [{ field: 'handover_notes', rowKey: 'DS', text: 'sample handover note' }],
      })
      expect(r.status).toBe('ready')
    })
    describe('inspection edit: the gate alone decides (2d: owners can save their own live inspection)', () => {
      const edit = (surface: 'inspection-mcdo-edit' | 'inspection-ps-edit', n: string) => ({
        kind: 'inspection' as const, surface,
        filingToken: '00000000-0000-0000-0000-0000000000' + n, context: { inspectionId: 'a1000000-0000-0000-0000-000000000001' },
        segments: [{ field: 'rm_mic_concerns', text: 'guard was seen sleeping at the post' }],
      })
      for (const [surface, n] of [['inspection-mcdo-edit', 'f1'], ['inspection-ps-edit', 'f2']] as const) {
        const setup = (roles: string[]) => {
          s.modes = { inspection_filing: 'on' }
          s.profileRoles = roles
          s.raw = {
            ok: true, stopReason: 'end_turn', latencyMs: 5,
            usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 },
            text: JSON.stringify({ segments: [{ key: 'rm_mic_concerns', text: 'X.', categories: ['grammar'] }] }),
          }
        }
        it(`${surface}: a non-admin OWNER (gate ok) proceeds — no admin-role requirement`, async () => {
          setup(['sa'])
          const { callModelRaw } = await import('../claude')
          const r = await checkFilingGrammar(edit(surface, n))
          expect(r.status).toBe('ready')
          expect(callModelRaw).toHaveBeenCalled()
        })
        it(`${surface}: a gate denial (not the owner / trashed row) -> no model call, not ready`, async () => {
          setup(['sa'])
          s.gate = { ok: false, error: 'Record not found.' }
          const { callModelRaw } = await import('../claude')
          const r = await checkFilingGrammar(edit(surface, n))
          expect(r.status).not.toBe('ready')
          expect(callModelRaw).not.toHaveBeenCalled()
        })
        it(`${surface}: admin proceeds`, async () => {
          setup(['admin'])
          expect((await checkFilingGrammar(edit(surface, n))).status).toBe('ready')
        })
      }
    })
    describe('dar-supervisor closed payroll period (mirrors submitDarForDate)', () => {
      const darInput = {
        kind: 'dar' as const, surface: 'dar-supervisor' as const,
        filingToken: '00000000-0000-0000-0000-0000000000e1', context: { detachmentId: 'd4000000-0000-0000-0000-000000000001', date: '2026-09-28' },
        segments: [{ field: 'handover_notes', rowKey: 'DS', text: 'sample handover note' }],
      }
      const setup = (role: string, closed: boolean) => {
        s.modes = { dar_filing: 'on' }
        s.gate = { ok: true, access: { userId: 'u1', role } }
        s.periodClosed = closed
        s.raw = {
          ok: true, stopReason: 'end_turn', latencyMs: 5,
          usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 },
          text: JSON.stringify({ segments: [{ key: 'handover_notes:DS', text: 'Sample handover note.', categories: ['grammar'] }] }),
        }
      }
      it('closed period + supervisor: no model call, hidden', async () => {
        setup('supervisor', true)
        const { callModelRaw } = await import('../claude')
        const r = await checkFilingGrammar(darInput)
        expect(r.status).not.toBe('ready')
        expect(callModelRaw).not.toHaveBeenCalled()
      })
      it('unreadable period lock + supervisor: no model call, hidden (fails closed)', async () => {
        setup('supervisor', false)
        s.periodLock = 'unknown'
        const { callModelRaw } = await import('../claude')
        const r = await checkFilingGrammar(darInput)
        expect(r.status).not.toBe('ready')
        expect(callModelRaw).not.toHaveBeenCalled()
      })
      it('unreadable period lock + admin: proceeds (admin bypass)', async () => {
        setup('admin', false)
        s.periodLock = 'unknown'
        expect((await checkFilingGrammar(darInput)).status).toBe('ready')
      })
      it('closed period + admin: proceeds', async () => {
        setup('admin', true)
        expect((await checkFilingGrammar(darInput)).status).toBe('ready')
      })
      it('open period + supervisor: proceeds', async () => {
        setup('supervisor', false)
        expect((await checkFilingGrammar(darInput)).status).toBe('ready')
      })
    })
    it('rejects an invalid uuid in context (e.g. detachmentId)', async () => {
      const r = await checkFilingGrammar({
        kind: 'dar', surface: 'dar-supervisor',
        filingToken: '00000000-0000-0000-0000-0000000000d3', context: { detachmentId: 'not-a-uuid', date: '2026-09-28' },
        segments: [{ field: 'handover_notes', rowKey: 'DS', text: 'sample handover note' }],
      })
      expect(r).toEqual({ status: 'error' })
    })
    it('rejects a malformed date in context', async () => {
      const r = await checkFilingGrammar({
        kind: 'dar', surface: 'dar-supervisor',
        filingToken: '00000000-0000-0000-0000-0000000000d4', context: { detachmentId: 'd4000000-0000-0000-0000-000000000001', date: '09/28/2026' },
        segments: [{ field: 'handover_notes', rowKey: 'DS', text: 'sample handover note' }],
      })
      expect(r).toEqual({ status: 'error' })
    })
    it('rejects a non-object input instead of throwing', async () => {
      const { callModelRaw } = await import('../claude')
      const { gateGuardUirFiling } = await import('@/lib/reports/filing-gates')
      const r = await checkFilingGrammar(null as never)
      expect(r).toEqual({ status: 'error' })
      expect(gateGuardUirFiling).not.toHaveBeenCalled()
      expect(callModelRaw).not.toHaveBeenCalled()
    })
    it('rejects a non-UUID filing token', async () => {
      const { callModelRaw } = await import('../claude')
      const r = await checkFilingGrammar({ ...baseInput, filingToken: 'tok-1' })
      expect(r).toEqual({ status: 'error' })
      expect(callModelRaw).not.toHaveBeenCalled()
    })
    it('rejects a null context on a surface that requires one (uir-resubmit needs reportId)', async () => {
      const { callModelRaw } = await import('../claude')
      const { gateGuardUirResubmit } = await import('@/lib/reports/filing-gates')
      const r = await checkFilingGrammar({
        kind: 'uir', surface: 'uir-resubmit', filingToken: '00000000-0000-0000-0000-0000000000d5',
        context: null as never, segments: [{ field: 'what_text', text: 'guard seen asleep' }],
      })
      expect(r).toEqual({ status: 'error' })
      expect(gateGuardUirResubmit).not.toHaveBeenCalled()
      expect(callModelRaw).not.toHaveBeenCalled()
    })
    it('rejects a segments array containing a non-object element instead of throwing', async () => {
      const { callModelRaw } = await import('../claude')
      const { gateGuardUirFiling } = await import('@/lib/reports/filing-gates')
      const r = await checkFilingGrammar({
        ...baseInput, filingToken: '00000000-0000-0000-0000-0000000000d6',
        segments: [null as never],
      })
      expect(r).toEqual({ status: 'error' })
      expect(gateGuardUirFiling).not.toHaveBeenCalled()
      expect(callModelRaw).not.toHaveBeenCalled()
    })
  })
})

describe('3b F7: the suggestion is stored in the persisted form of its field', () => {
  const model = (key: string, text: string) => ({
    ok: true, stopReason: 'end_turn', latencyMs: 5, usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 },
    text: JSON.stringify({ segments: [{ key, text, categories: ['taglish_translation'] }] }),
  })
  it('a padded suggestion on a TRIM field (inspection concerns) is stored trimmed', async () => {
    const { insertChecks } = await import('../store')
    s.modes = { inspection_filing: 'on' }
    s.raw = model('rm_mic_concerns', '  None reported.  ')
    const r = await checkFilingGrammar({
      kind: 'inspection', surface: 'inspection-mcdo-submit', filingToken: '00000000-0000-0000-0000-000000000002',
      context: {}, segments: [{ field: 'rm_mic_concerns', text: 'wala po konsern' }],
    })
    expect(r.status).toBe('ready')
    const rows = (insertChecks as any).mock.calls[0][0] // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(rows[0]).toMatchObject({ field: 'rm_mic_concerns', original_text: 'wala po konsern', suggested_text: 'None reported.' })
  })
  it('a padded suggestion on an UNTRIMMED field (CI narrative) is stored exactly as the model wrote it', async () => {
    const { insertChecks } = await import('../store')
    s.modes = { ci_filing: 'on' }
    s.raw = model('what_text', '  The guard was seen sleeping.  ')
    await checkFilingGrammar({
      kind: 'ci', surface: 'ci-submit', filingToken: '00000000-0000-0000-0000-000000000003',
      context: {}, segments: [{ field: 'what_text', text: 'guard seen sleep' }],
    })
    expect((insertChecks as any).mock.calls[0][0][0].suggested_text).toBe('  The guard was seen sleeping.  ') // eslint-disable-line @typescript-eslint/no-explicit-any
  })
  it('a blank suggestion is still refused by the validator — canonicalising never turns a refusal into a stored blank', async () => {
    const { insertChecks } = await import('../store')
    s.modes = { inspection_filing: 'on' }
    s.raw = model('rm_mic_concerns', '   ')   // blank is rejected by the validator before anything is stored
    const r = await checkFilingGrammar({
      kind: 'inspection', surface: 'inspection-mcdo-submit', filingToken: '00000000-0000-0000-0000-000000000004',
      context: {}, segments: [{ field: 'rm_mic_concerns', text: 'wala po konsern' }],
    })
    expect(r).toEqual({ status: 'error' })
    expect(insertChecks).not.toHaveBeenCalled()
  })
})

describe('3b CRLF: a FormData field arrives in its persisted CRLF form; the model works in LF', () => {
  const model = (key: string, text: string, categories: string[]) => ({
    ok: true, stopReason: 'end_turn', latencyMs: 5, usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 },
    text: JSON.stringify({ segments: [{ key, text, categories }] }),
  })
  const ciInput = (text: string) => ({
    kind: 'ci' as const, surface: 'ci-submit' as const, filingToken: '00000000-0000-0000-0000-000000000005',
    context: {}, segments: [{ field: 'what_text', text }],
  })
  // MUTATION: send seg.text (CRLF) to the model instead of lfNewlines(seg.text) → the userContent carries \r and the echo case errors.
  it('the model is sent LF, so an unchanged multi-line echo validates (ready, no error) and stores suggestion = original', async () => {
    const { insertChecks } = await import('../store')
    const { callModelRaw } = await import('../claude')
    s.modes = { ci_filing: 'on' }
    s.raw = model('what_text', 'line one\nline two', [])              // the model echoes the text unchanged, in LF
    const r = await checkFilingGrammar(ciInput('line one\r\nline two'))
    expect(r.status).toBe('ready')
    expect(String((callModelRaw as any).mock.calls[0][0].userContent)).not.toContain('\\r') // eslint-disable-line @typescript-eslint/no-explicit-any
    const row = (insertChecks as any).mock.calls[0][0][0] // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(row).toMatchObject({ original_text: 'line one\r\nline two', suggested_text: 'line one\r\nline two' })
  })
  // MUTATION: drop the CRLF step from persistedForm → the stored suggestion keeps LF and can never equal the CRLF saved text.
  it('a changed multi-line suggestion is stored CRLF (the bytes the multipart save persists)', async () => {
    const { insertChecks } = await import('../store')
    s.modes = { ci_filing: 'on' }
    s.raw = model('what_text', 'Line one.\nLine two.', ['grammar'])
    const r = await checkFilingGrammar(ciInput('line one\r\nline two'))
    expect(r.status).toBe('ready')
    expect((insertChecks as any).mock.calls[0][0][0].suggested_text).toBe('Line one.\r\nLine two.') // eslint-disable-line @typescript-eslint/no-explicit-any
  })
})
