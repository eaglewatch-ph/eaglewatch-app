// lib/ai-grammar/__tests__/record-filing.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      if (s.rpcError) return { data: null, error: { message: 'narrative text must never be logged', code: s.rpcError as string } }
      return { data: s.rpcData ?? { token: TOKEN, replay: false, decisions: [], dropped: [] }, error: null }
    },
  }),
}))
const activeMock = vi.hoisted(() => vi.fn())
vi.mock('../active', () => ({ assertActiveAccount: activeMock }))
const captured: unknown[] = []
vi.mock('@sentry/nextjs', () => ({ captureException: (e: unknown) => captured.push(e) }))
const logged: unknown[][] = []

const ACTOR = '11111111-1111-4111-8111-111111111111'
const TOKEN = '22222222-2222-4222-8222-222222222222'
const CHECK = '33333333-3333-4333-8333-333333333333'
const REPORT = '44444444-4444-4444-8444-444444444444'

beforeEach(() => {
  for (const k of Object.keys(s)) delete s[k]
  rpcCalls.length = 0; captured.length = 0; logged.length = 0
  activeMock.mockReset()
  activeMock.mockImplementation(async () => (s.active ?? { ok: true, userId: ACTOR }))
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logged.push(a) })
})

import {
  recordFiling, recordFilingBestEffort, recordFilingFromForm, parseGrammarFormFields,
  iasRef, inspectionRef, darRef, type RecordFilingInput,
} from '../record-filing'

const base = (over: Partial<RecordFilingInput> = {}): RecordFilingInput => ({
  kind: 'ci', surface: 'ci-submit', actor: ACTOR, token: TOKEN,
  target: { reportId: REPORT, narrativeRev: 0 }, saved: {}, decisions: [], ...over,
})

describe('recordFiling', () => {
  it('calls ai_grammar_record_filing with exactly the RPC parameter names for ci/uir', async () => {
    await recordFiling(base({
      kind: 'uir', surface: 'uir-submit',
      saved: { what_text: 'The guard was seen sleeping.' },
      decisions: [{ checkId: CHECK, finalText: 'The guard was seen sleeping.' }],
    }))
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0]).toEqual({
      name: 'ai_grammar_record_filing',
      args: {
        p_kind: 'uir', p_surface: 'uir-submit', p_actor: ACTOR, p_token: TOKEN,
        p_target: { reportId: REPORT, narrativeRev: 0 },
        p_saved: { what_text: 'The guard was seen sleeping.' },
        p_decisions: [{ checkId: CHECK, finalText: 'The guard was seen sleeping.' }],
      },
    })
  })

  it('calls with a reportRef target for ias/inspection/dar', async () => {
    await recordFiling(base({ kind: 'ias', surface: 'ias-save', target: { reportRef: iasRef('ias-1') }, saved: { deviation: 'x' } }))
    expect(rpcCalls[0].args).toMatchObject({ p_target: { reportRef: 'ias_records:ias-1' } })
  })

  it('returns the RPC receipt (token, replay, decisions, dropped)', async () => {
    s.rpcData = { token: TOKEN, replay: true, decisions: [{ checkId: CHECK, choice: 'use', historyWritten: true }], dropped: [] }
    expect(await recordFiling(base())).toEqual(s.rpcData)
  })

  it('throws on an RPC error carrying only the code (recordFiling does NOT swallow)', async () => {
    s.rpcError = 'P0001'
    const err = await recordFiling(base()).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain('P0001')
    expect(err.message).not.toContain('narrative text')
  })

  it('throws (never reaches the RPC) when assertActiveAccount denies', async () => {
    s.active = { ok: false, error: 'inactive' }
    await expect(recordFiling(base())).rejects.toThrow(/active account/)
    expect(rpcCalls).toHaveLength(0)
  })

  it('throws (never reaches the RPC) when the active account is not the actor', async () => {
    s.active = { ok: true, userId: '99999999-9999-4999-8999-999999999999' }
    await expect(recordFiling(base())).rejects.toThrow(/active account/)
    expect(rpcCalls).toHaveLength(0)
  })

  it('throws (never reaches the RPC) on a wrong kind, non-UUID token/actor/checkId, or too many decisions', async () => {
    await expect(recordFiling(base({ kind: 'bogus' as never }))).rejects.toThrow(/invalid/)
    await expect(recordFiling(base({ token: 'tok-1' }))).rejects.toThrow(/invalid/)
    await expect(recordFiling(base({ actor: 'nope' }))).rejects.toThrow(/invalid/)
    await expect(recordFiling(base({ decisions: [{ checkId: 'c1', finalText: null }] }))).rejects.toThrow(/invalid/)
    await expect(recordFiling(base({
      decisions: Array.from({ length: 61 }, () => ({ checkId: CHECK, finalText: null })),
    }))).rejects.toThrow(/invalid/)
    expect(rpcCalls).toHaveLength(0)
    expect(activeMock).not.toHaveBeenCalled()
  })
})

describe('recordFilingBestEffort', () => {
  it('never throws on an RPC error; logs ids + code only (no message text)', async () => {
    s.rpcError = '40001'
    await expect(recordFilingBestEffort(base())).resolves.toBeUndefined()
    expect(captured).toHaveLength(1)
    const dump = JSON.stringify([logged, (captured[0] as Error).message])
    expect(dump).toContain('40001')
    expect(dump).not.toContain('narrative text')
  })

  it('does nothing observable on success', async () => {
    await recordFilingBestEffort(base())
    expect(captured).toHaveLength(0)
    expect(logged).toHaveLength(0)
  })

  it('never calls the RPC and never fails filing for an inactive actor', async () => {
    s.active = { ok: false, error: 'inactive' }
    await expect(recordFilingBestEffort(base())).resolves.toBeUndefined()
    expect(rpcCalls).toHaveLength(0)
    expect(captured).toHaveLength(1)
  })

  it('never throws even if assertActiveAccount itself rejects', async () => {
    activeMock.mockRejectedValue(new Error('cookies unavailable'))
    await expect(recordFilingBestEffort(base())).resolves.toBeUndefined()
    expect(rpcCalls).toHaveLength(0)
  })
})

describe('parseGrammarFormFields', () => {
  it('returns null when the token field is absent (every request until PR 3 ships)', () => {
    expect(parseGrammarFormFields(new FormData())).toBeNull()
  })
  it('returns null when the token is present but decisions is missing', () => {
    const fd = new FormData(); fd.set('__grammar_token', TOKEN)
    expect(parseGrammarFormFields(fd)).toBeNull()
  })
  it('returns null on malformed JSON, a non-array, a non-UUID token or a non-UUID checkId', () => {
    const fd = new FormData(); fd.set('__grammar_token', TOKEN); fd.set('__grammar_decisions', '{not json')
    expect(parseGrammarFormFields(fd)).toBeNull()
    fd.set('__grammar_decisions', '{"a":1}')
    expect(parseGrammarFormFields(fd)).toBeNull()
    fd.set('__grammar_decisions', JSON.stringify([{ checkId: 'c1' }]))
    expect(parseGrammarFormFields(fd)).toBeNull()
    fd.set('__grammar_token', 'tok-1'); fd.set('__grammar_decisions', '[]')
    expect(parseGrammarFormFields(fd)).toBeNull()
  })
  it('returns null (does not throw) when the field is a File rather than a string', () => {
    const fd = new FormData(); fd.set('__grammar_token', new File(['x'], 'x.txt')); fd.set('__grammar_decisions', '[]')
    expect(parseGrammarFormFields(fd)).toBeNull()
  })
  it('parses a valid pair; a missing finalText becomes null; an empty array is valid', () => {
    const fd = new FormData()
    fd.set('__grammar_token', TOKEN)
    fd.set('__grammar_decisions', JSON.stringify([{ checkId: CHECK }, { checkId: CHECK, finalText: 'x' }]))
    expect(parseGrammarFormFields(fd)).toEqual({
      token: TOKEN, decisions: [{ checkId: CHECK, finalText: null }, { checkId: CHECK, finalText: 'x' }],
    })
    fd.set('__grammar_decisions', '[]')
    expect(parseGrammarFormFields(fd)).toEqual({ token: TOKEN, decisions: [] })
  })
})

describe('recordFilingFromForm (the one call every save action makes)', () => {
  const build = vi.fn(() => ({ target: { reportId: REPORT, narrativeRev: 0 }, saved: { what_text: 'x' } }))
  beforeEach(() => build.mockClear())

  it('ABSENT grammar fields: complete no-op — no DB call, no account check, builder not run, nothing logged', async () => {
    await expect(recordFilingFromForm(new FormData(), { kind: 'ci', surface: 'ci-submit', actor: ACTOR, build })).resolves.toBeUndefined()
    expect(rpcCalls).toHaveLength(0)
    expect(activeMock).not.toHaveBeenCalled()
    expect(build).not.toHaveBeenCalled()
    expect(captured).toHaveLength(0)
    expect(logged).toHaveLength(0)
  })

  it('MALFORMED grammar fields: no-op + a log, never throws, no DB call', async () => {
    const fd = new FormData(); fd.set('__grammar_token', 'not-a-uuid'); fd.set('__grammar_decisions', '[]')
    await expect(recordFilingFromForm(fd, { kind: 'ci', surface: 'ci-submit', actor: ACTOR, build })).resolves.toBeUndefined()
    expect(rpcCalls).toHaveLength(0)
    expect(logged).toHaveLength(1)
  })

  it('valid fields: builds the target/saved and records', async () => {
    const fd = new FormData(); fd.set('__grammar_token', TOKEN); fd.set('__grammar_decisions', JSON.stringify([{ checkId: CHECK, finalText: 'x' }]))
    await recordFilingFromForm(fd, { kind: 'ci', surface: 'ci-submit', actor: ACTOR, build })
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0].args).toMatchObject({
      p_token: TOKEN, p_target: { reportId: REPORT, narrativeRev: 0 }, p_saved: { what_text: 'x' },
      p_decisions: [{ checkId: CHECK, finalText: 'x' }],
    })
  })

  it('a throwing builder never propagates', async () => {
    const fd = new FormData(); fd.set('__grammar_token', TOKEN); fd.set('__grammar_decisions', '[]')
    await expect(recordFilingFromForm(fd, { kind: 'ci', surface: 'ci-submit', actor: ACTOR, build: () => { throw new Error('boom') } })).resolves.toBeUndefined()
    expect(rpcCalls).toHaveLength(0)
    expect(captured).toHaveLength(1)
  })
})

describe('ref builders', () => {
  it('inspectionRef names the table', () => {
    expect(inspectionRef('sa_inspections_sp', 'i1')).toBe('sa_inspections_sp:i1')
    expect(inspectionRef('sa_inspections_planet_sports_sp', 'i1')).toBe('sa_inspections_planet_sports_sp:i1')
  })
  it('darRef combines detachment + date', () => {
    expect(darRef('d1', '2026-09-28')).toBe('dar:d1:2026-09-28')
  })
})
