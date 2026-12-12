// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SendRow } from '../types'

const w = vi.hoisted(() => ({
  narrative: new Map<string, { rev: number; current: Record<string, string | null> }>(),
  facts: new Map<string, Record<string, unknown>>(),
  modes: { uir_review: 'on' } as Record<string, string>,
  slot: true,
}))

const runModelAs = vi.hoisted(() => vi.fn())
const raiseMcdoNotice = vi.hoisted(() => vi.fn(async () => true))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/ai-grammar/keys', () => ({ apiKeyEnvFor: () => 'ANTHROPIC_API_KEY' }))
vi.mock('@/lib/ai-grammar/key-pool', () => ({ aiSlotAvailable: async () => w.slot }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes: async () => w.modes }))
vi.mock('../events', () => ({ raiseMcdoNotice }))
vi.mock('@/lib/ai-grammar/review', async () => {
  const { classifyFields } = await import('@/lib/ai-grammar/select-fields')
  const { textHash } = await import('@/lib/ai-grammar/hash')
  const { narrativeFieldsFor } = await import('@/lib/reports/narrative-fields')
  return {
    runModelAs,
    readCurrentNarrativeAs: async (_c: unknown, _k: string, id: string) => w.narrative.get(id) ?? null,
    loadFacts: async (_k: string, id: string) => w.facts.get(id) ?? {},
    classifyForReport: (kind: 'uir', current: Record<string, string | null>, facts: Record<string, never>) =>
      classifyFields({ fields: narrativeFieldsFor(kind), current, facts, hash: textHash }),
  }
})

import { applyFingerprint, backlogToPrepare, runAiPresend, type PresendSettings, type PresendStore } from '../ai-presend'
import { textHash } from '@/lib/ai-grammar/hash'

const NOW = Date.parse('2026-11-12T02:00:00Z') // 10:00 PHT
const ACTOR = 'actor-1'
const SETTINGS: PresendSettings = {
  newEnabled: true,
  backlogEnabled: true,
  aiPausedAt: null,
  newEnabledBy: 'new-admin',
  backlogEnabledBy: 'backlog-admin',
  ramp: { day1: 50, days2to4: 200, after: 600 },
}

function send(id: string, over: Partial<SendRow> = {}): SendRow {
  return {
    uir_id: id, lane: 'new', state: 'awaiting_ai', input_rev: 4, prepared_input_rev: null, hold_reasons: [], held_checked_at: null,
    incident_day: '2026-11-10', filed_at: '2026-11-10T01:00:00Z', chain_group: null, chain_generation: null, ready_at: null,
    approved_by: ACTOR, mcdo_status: null, status_source: null, override_mcdo_type: null, override_by: null, ai_suggested_type: null, ai_type_asked_at: null,
    ai_tidy: 'pending', ai_op_id: `op-${id}`, ai_failures: 0, chain_first_uir_id: null, repeat_of_uir_id: null, is_update: false,
    force_send: false, mapping_version: 1, store_hash: 'h', definition_hash: 'd', response_id: null, sent_attempt_id: null, sent_at: null,
    duplicate_response_id: null, duplicate_cleared_by: null, claim_id: null, claimed_at: null, edited_after_send: false,
    ineligible_after_send: false, last_error_code: null, next_attempt_at: null, created_at: '2026-11-10T01:00:00Z',
    updated_at: '2026-11-10T01:00:00Z', ...over,
  } as SendRow
}

const WHAT = 'guard seen sleeping at the post'
const HOW = 'plate 1234 was seen leaving'

function check(id: string, field: string, original: string, suggested: string, rejected = false) {
  return { check: { id, field, source_hash: textHash(original), original_text: original, suggested_text: suggested, drift_flags: [], categories: [], rejected }, latest: null, writerKept: false }
}

function seed(id: string, facts: Record<string, unknown>, current: Record<string, string | null> = { what_text: WHAT, how_text: HOW }) {
  w.narrative.set(id, { rev: 9, current: { who_text: null, what_text: null, where_text: null, why_text: null, how_text: null, actions_taken: null, ...current } })
  w.facts.set(id, facts)
}

function fakeStore(rows: { new?: SendRow[]; backlog?: SendRow[] } = {}, over: Partial<PresendStore> = {}) {
  let paused = false
  let streak = 0
  const calls = {
    streak: [] as number[],
    transition: [] as Array<{ row: string; to: string; patch: Record<string, unknown> }>,
    apply: [] as Array<Parameters<PresendStore['applySystem']>[0]>,
    awaiting: [] as Array<{ lane: string; limit: number }>,
    pause: [] as string[],
    bump: [] as string[],
    renew: 0,
  }
  const store: PresendStore = {
    settings: async () => SETTINGS,
    awaiting: async ({ lane, limit }) => {
      calls.awaiting.push({ lane, limit })
      return (rows[lane] ?? []).slice(0, limit)
    },
    queuedBacklog: async () => 0,
    backlogSendDays: async () => [],
    renewLease: async () => { calls.renew++; return true },
    transition: async ({ row, to, patch }) => { calls.transition.push({ row: row.uir_id, to, patch }); return 'ok' },
    applySystem: async (a) => { calls.apply.push(a); return 'applied' },
    pause: async (reason) => { calls.pause.push(reason); const first = !paused; paused = true; return first },
    timeoutStreak: async () => streak,
    setTimeoutStreak: async (n) => { streak = n; calls.streak.push(n) },
    bumpChain: async (g) => { calls.bump.push(g) },
    ...over,
  }
  return { store, calls }
}

const base = { maxCalls: 10, deadline: NOW + 600_000, leaseOwner: 'lease-1' }
const deps = (store: PresendStore) => ({ store, client: {}, now: () => NOW })

beforeEach(() => {
  w.narrative.clear()
  w.facts.clear()
  w.modes = { uir_review: 'on' }
  w.slot = true
  runModelAs.mockReset()
  raiseMcdoNotice.mockClear()
  process.env.ANTHROPIC_API_KEY = 'test-key'
})

describe('runAiPresend: applying fixes', () => {
  it('clean + drift: only the clean fix is applied, through the system RPC with the row op id', async () => {
    seed('u1', {
      what_text: check('c-what', 'what_text', WHAT, 'Guard seen sleeping at the post.'),
      how_text: check('c-how', 'how_text', HOW, 'The plate was seen leaving.'), // drops 1234 -> number_missing
    })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(runModelAs).not.toHaveBeenCalled()
    expect(calls.apply).toHaveLength(1)
    const items = [{ check_id: 'c-what', final_text: 'Guard seen sleeping at the post.' }]
    expect(calls.apply[0]).toMatchObject({ reportId: 'u1', opId: 'op-u1', actor: ACTOR, expectedRev: 9, items })
    expect(calls.apply[0].fingerprint).toBe(applyFingerprint('u1', ACTOR, 9, items))
    expect(calls.transition).toHaveLength(0) // the RPC queues the row itself
    expect(r).toMatchObject({ applied: 1, paused: null, stoppedBy: null })
  })

  it('an SA-rejected suggestion is not applied; nothing left -> queued with no_fixes', async () => {
    seed('u1', { what_text: check('c-what', 'what_text', WHAT, 'Guard seen sleeping at the post.', true) }, { what_text: WHAT })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(calls.apply).toHaveLength(0)
    expect(calls.transition).toEqual([{ row: 'u1', to: 'queued', patch: { ai_tidy: 'no_fixes', prepared_input_rev: 4 } }])
    expect(r.noFixes).toBe(1)
  })

  it('only drift-flagged fixes -> nothing applied, queued with no_fixes', async () => {
    seed('u1', { how_text: check('c-how', 'how_text', HOW, 'The plate was seen leaving.') }, { how_text: HOW })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    await runAiPresend(base, deps(store))
    expect(calls.apply).toHaveLength(0)
    expect(calls.transition[0]).toMatchObject({ to: 'queued', patch: { ai_tidy: 'no_fixes' } })
  })

  it('unchecked fields are sent to the model on the budget of the run, then the published checks are applied', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockImplementation(async () => {
      w.facts.set('u1', { what_text: check('c-what', 'what_text', WHAT, 'Guard seen sleeping at the post.') })
      return { ok: true }
    })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(runModelAs).toHaveBeenCalledTimes(1)
    const [ctx, input, opts] = runModelAs.mock.calls[0]
    expect(ctx).toEqual({ kind: 'uir', id: 'u1', userId: ACTOR, eligible: true })
    expect(input).toEqual({ what_text: WHAT })
    expect(opts).toEqual({ timeoutMs: 60_000, maxRetries: 2 })
    expect(calls.apply).toHaveLength(1)
    expect(r).toMatchObject({ calls: 1, applied: 1 })
  })

  it('a stale apply (empty RPC result) drops the row: no pause, no failure count', async () => {
    seed('u1', { what_text: check('c-what', 'what_text', WHAT, 'Guard seen sleeping at the post.') }, { what_text: WHAT })
    const { store, calls } = fakeStore({ new: [send('u1')] }, { applySystem: async () => 'stale' })
    const r = await runAiPresend(base, deps(store))
    expect(r).toMatchObject({ stale: 1, paused: null })
    expect(calls.pause).toEqual([])
    expect(calls.transition).toEqual([])
  })

  it('the apply RPC refusing the privilege is systemic (D15)', async () => {
    seed('u1', { what_text: check('c-what', 'what_text', WHAT, 'Guard seen sleeping at the post.') }, { what_text: WHAT })
    const { store, calls } = fakeStore({ new: [send('u1')] }, { applySystem: async () => 'privilege' })
    const r = await runAiPresend(base, deps(store))
    expect(r.paused).toBe('permission')
    expect(calls.pause).toEqual(['permission'])
  })
})

describe('runAiPresend: a field still being checked', () => {
  it('another request holds the check (in flight): not queued, not paused', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ inFlight: true })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(r).toMatchObject({ waiting: 1, paused: null, stoppedBy: null })
    expect(calls.transition).toEqual([])
    expect(calls.apply).toEqual([])
    expect(calls.pause).toEqual([])
  })

  it('the model answered but a field still has no check: not queued, not paused', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: true }) // published nothing
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(r.waiting).toBe(1)
    expect(calls.transition).toEqual([])
    expect(calls.pause).toEqual([])
  })
})

describe('runAiPresend: systemic failures pause (D15)', () => {
  it('a provider error pauses with one notice and stops before the next row', async () => {
    seed('u1', {}, { what_text: WHAT })
    seed('u2', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'error', errorCode: 'api_500' } })
    const { store, calls } = fakeStore({ new: [send('u1'), send('u2')] })
    const r = await runAiPresend(base, deps(store))
    expect(r).toMatchObject({ paused: 'provider_error', stoppedBy: 'paused', calls: 1 })
    expect(calls.pause).toEqual(['provider_error'])
    expect(raiseMcdoNotice).toHaveBeenCalledTimes(1)
    expect((raiseMcdoNotice.mock.calls as unknown[][])[0][0]).toMatchObject({ kind: 'ai_unavailable', payload: { reason: 'provider_error' } })
    expect(calls.transition).toEqual([]) // the row stays awaiting_ai, never sent untidied
  })

  it('a paused budget reservation pauses', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ paused: true })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(r.paused).toBe('budget_paused')
    expect(calls.pause).toEqual(['budget_paused'])
    expect(raiseMcdoNotice).toHaveBeenCalledTimes(1)
  })

  it('no key slot with room pauses before any model call', async () => {
    seed('u1', {}, { what_text: WHAT })
    w.slot = false
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(r.paused).toBe('no_key_slot')
    expect(runModelAs).not.toHaveBeenCalled()
    expect(calls.pause).toEqual(['no_key_slot'])
  })

  it('a missing key pauses with that reason', async () => {
    seed('u1', {}, { what_text: WHAT })
    process.env.ANTHROPIC_API_KEY = ''
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(r.paused).toBe('missing_key')
    expect(calls.pause).toEqual(['missing_key'])
    expect(runModelAs).not.toHaveBeenCalled()
  })

  it('the grammar switch off pauses with that reason, but only when a row is waiting', async () => {
    w.modes = { uir_review: 'off' }
    const idle = fakeStore({ new: [] })
    expect((await runAiPresend(base, deps(idle.store))).paused).toBeNull()
    expect(idle.calls.pause).toEqual([])
    seed('u1', {}, { what_text: WHAT })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    expect((await runAiPresend(base, deps(store))).paused).toBe('grammar_off')
    expect(calls.pause).toEqual(['grammar_off'])
  })

  it('a full-length timeout pauses', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'error', errorCode: 'timeout' } })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend({ ...base, deadline: NOW + 300_000 }, deps(store))
    expect(runModelAs.mock.calls[0][2]).toMatchObject({ timeoutMs: 60_000 })
    expect(r.paused).toBe('timeout')
    expect(calls.pause).toEqual(['timeout'])
  })

  it('only ONE notice per pause: a run that finds the pause already set raises none', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'error', errorCode: 'api_529' } })
    const { store } = fakeStore({ new: [send('u1')] })
    await runAiPresend(base, deps(store))
    await runAiPresend(base, deps(store)) // the second run's pause() answers "already paused"
    expect(raiseMcdoNotice).toHaveBeenCalledTimes(1)
  })

  it('an already paused system does nothing', async () => {
    const { store, calls } = fakeStore({ new: [send('u1')] }, { settings: async () => ({ ...SETTINGS, aiPausedAt: '2026-11-12T00:00:00Z' }) })
    const r = await runAiPresend(base, deps(store))
    expect(r.stoppedBy).toBe('ai_paused')
    expect(calls.awaiting).toEqual([])
  })
})

describe('runAiPresend: deadline, lease, call budget', () => {
  it('a timeout on a call that had a real (deadline-shortened) budget counts against the row, no pause yet', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'error', errorCode: 'timeout' } })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend({ ...base, deadline: NOW + 40_000 }, deps(store))
    expect(runModelAs.mock.calls[0][2]).toMatchObject({ timeoutMs: 30_000 }) // 40 s - 10 s
    expect(r).toMatchObject({ paused: null, rowFailures: 1 })
    expect(calls.transition).toEqual([{ row: 'u1', to: 'awaiting_ai', patch: { ai_failures: 1 } }])
    expect(calls.streak).toEqual([1])
    expect(calls.pause).toEqual([])
    expect(raiseMcdoNotice).not.toHaveBeenCalled()
  })

  it('the second timeout on a row holds it ai_failed', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'error', errorCode: 'timeout' } })
    const { store, calls } = fakeStore({ new: [send('u1', { ai_failures: 1 })] })
    const r = await runAiPresend({ ...base, deadline: NOW + 40_000 }, deps(store))
    expect(r.heldFailed).toBe(1)
    expect(calls.transition[0]).toMatchObject({ row: 'u1', to: 'held', patch: { hold_reasons: ['ai_failed'], ai_failures: 2 } })
  })

  it('the third timed-out call in a row pauses with timeout and one notice, and resets the count', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'error', errorCode: 'timeout' } })
    const { store, calls } = fakeStore({ new: [send('u1')] }, { timeoutStreak: async () => 2 })
    const r = await runAiPresend({ ...base, deadline: NOW + 40_000 }, deps(store))
    expect(r).toMatchObject({ paused: 'timeout', stoppedBy: 'paused' })
    expect(calls.pause).toEqual(['timeout'])
    expect(raiseMcdoNotice).toHaveBeenCalledTimes(1)
    expect(calls.transition).toEqual([]) // the pause is not the row's fault
    expect(calls.streak).toEqual([0])
  })

  it('an answer (even a refusal) resets the timeout count', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'refused', errorCode: 'refused' } })
    const { store, calls } = fakeStore({ new: [send('u1')] }, { timeoutStreak: async () => 2 })
    await runAiPresend({ ...base, deadline: NOW + 40_000 }, deps(store))
    expect(calls.streak).toEqual([0])
    expect(calls.pause).toEqual([])
  })

  it('less than 25 s left: no model call, no pause', async () => {
    seed('u1', {}, { what_text: WHAT })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend({ ...base, deadline: NOW + 24_000 }, deps(store))
    expect(runModelAs).not.toHaveBeenCalled()
    expect(r.stoppedBy).toBe('deadline')
    expect(calls.pause).toEqual([])
  })

  it('a lost lease stops before the row is touched', async () => {
    seed('u1', {}, { what_text: WHAT })
    const { store, calls } = fakeStore({ new: [send('u1')] }, { renewLease: async () => false })
    const r = await runAiPresend(base, deps(store))
    expect(r.stoppedBy).toBe('lease_lost')
    expect(runModelAs).not.toHaveBeenCalled()
    expect(calls.transition).toEqual([])
  })

  it('renews the lease before every row', async () => {
    for (const id of ['u1', 'u2']) seed(id, {}, { what_text: null, how_text: null })
    const { store, calls } = fakeStore({ new: [send('u1'), send('u2')] })
    await runAiPresend(base, deps(store))
    expect(calls.renew).toBe(2)
  })

  it('stops at maxCalls model calls', async () => {
    for (const id of ['u1', 'u2', 'u3']) seed(id, {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: true })
    const { store } = fakeStore({ new: [send('u1'), send('u2'), send('u3')] })
    const r = await runAiPresend({ ...base, maxCalls: 2 }, deps(store))
    expect(r.calls).toBeLessThanOrEqual(2)
  })
})

describe('runAiPresend: a failure specific to one row (D17)', () => {
  it('refused twice: the row is held ai_failed, the next row is processed, no pause', async () => {
    seed('u1', {}, { what_text: WHAT })
    seed('u2', { what_text: check('c2', 'what_text', WHAT, 'Guard seen sleeping at the post.') }, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'refused', errorCode: 'refusal:unknown' } })
    const { store, calls } = fakeStore({ new: [send('u1', { ai_failures: 1, chain_group: 'g|red|T' }), send('u2')] })
    const r = await runAiPresend(base, deps(store))
    expect(calls.transition[0]).toMatchObject({
      row: 'u1', to: 'held', patch: { ai_failures: 2, hold_reasons: ['ai_failed'], held_checked_at: new Date(NOW).toISOString() },
    })
    expect(calls.bump).toEqual(['g|red|T'])
    expect(calls.apply.map((a) => a.reportId)).toEqual(['u2'])
    expect(r).toMatchObject({ heldFailed: 1, applied: 1, paused: null })
    expect(calls.pause).toEqual([])
    expect(raiseMcdoNotice).not.toHaveBeenCalled()
  })

  it('the first refusal only counts: the row stays awaiting_ai with ai_failures 1', async () => {
    seed('u1', {}, { what_text: WHAT })
    runModelAs.mockResolvedValue({ ok: false, message: 'x', failure: { outcome: 'error', errorCode: 'invalid_output:bad_shape' } })
    const { store, calls } = fakeStore({ new: [send('u1')] })
    const r = await runAiPresend(base, deps(store))
    expect(calls.transition).toEqual([{ row: 'u1', to: 'awaiting_ai', patch: { ai_failures: 1 } }])
    expect(r).toMatchObject({ rowFailures: 1, paused: null })
  })
})

describe('runAiPresend: lanes', () => {
  it('new lane first, backlog second; the backlog is limited to the next send day allowance', async () => {
    const { store, calls } = fakeStore({}, { queuedBacklog: async () => 10 })
    await runAiPresend({ ...base, maxCalls: 500 }, deps(store))
    expect(calls.awaiting).toEqual([{ lane: 'new', limit: 500 }, { lane: 'backlog', limit: 40 }]) // day 1 = 50, 10 already tidied
  })

  it('a lane whose switch is off is not touched', async () => {
    const { store, calls } = fakeStore({}, { settings: async () => ({ ...SETTINGS, backlogEnabled: false }) })
    await runAiPresend(base, deps(store))
    expect(calls.awaiting.map((a) => a.lane)).toEqual(['new'])
  })

  it('a row with nobody to bill is skipped, not failed', async () => {
    seed('u1', {}, { what_text: WHAT })
    const { store, calls } = fakeStore({ backlog: [send('u1', { lane: 'backlog', approved_by: null })] }, { settings: async () => ({ ...SETTINGS, backlogEnabledBy: null }) })
    const r = await runAiPresend(base, deps(store))
    expect(r.waiting).toBe(1)
    expect(runModelAs).not.toHaveBeenCalled()
    expect(calls.pause).toEqual([])
  })

  it('the actor falls back to the lane enabler when the approver is the service role', async () => {
    seed('u1', { what_text: check('c', 'what_text', WHAT, 'Guard seen sleeping at the post.') }, { what_text: WHAT })
    const { store, calls } = fakeStore({ backlog: [send('u1', { lane: 'backlog', approved_by: null })] })
    await runAiPresend(base, deps(store))
    expect(calls.apply[0].actor).toBe('backlog-admin')
  })
})

describe('backlogToPrepare', () => {
  const ramp = { day1: 50, days2to4: 200, after: 600 }
  const nowIso = '2026-11-12T02:00:00Z'
  it('day 1 allowance minus rows already tidied and waiting', () => {
    expect(backlogToPrepare({ nowIso, ramp, sendDaysPht: [], queued: 0 })).toBe(50)
    expect(backlogToPrepare({ nowIso, ramp, sendDaysPht: [], queued: 70 })).toBe(0)
  })
  it('after sending today, tomorrow is day 2', () => {
    expect(backlogToPrepare({ nowIso, ramp, sendDaysPht: ['2026-11-12'], queued: 0 })).toBe(200)
  })
  it('day 5 onward uses the long-run ramp', () => {
    const days = ['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10']
    expect(backlogToPrepare({ nowIso, ramp, sendDaysPht: days, queued: 100 })).toBe(500)
  })
})
