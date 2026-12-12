// Two Anthropic API keys with a per-key monthly cap and an automatic switch (plan Task 17, spec D18).
// Pure picking rules, env gating, failover (credit error -> exhausted -> retried once on the other slot -> one notice) and
// the reservation routing in budget.ts. Fake keys only; no network.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
// What the fake ai_grammar_key_slots table answers: `rows` for a plain select (undefined = the order cannot be read, as before the
// priority column exists), the recorded updates, and an optional update error.
const table = vi.hoisted(() => ({
  rows: undefined as unknown, error: null as unknown, updateError: null as unknown, slotRows: [] as unknown[],
  updates: [] as { patch: Record<string, unknown>; col: string; value: unknown }[],
}))
const notifyAdmins = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ inAppExpected: true, inAppRowId: 'n1' })))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc,
    from: () => ({
      select: () => ({
        order: async () => ({ data: table.slotRows, error: null }),
        eq: () => ({ maybeSingle: async () => ({ data: { label: 'Account 1' }, error: null }) }),
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve({ data: table.rows, error: table.error }).then(resolve, reject),
      }),
      update: (patch: Record<string, unknown>) => ({
        eq: async (col: string, value: unknown) => { table.updates.push({ patch, col, value }); return { error: table.updateError } },
      }),
    }),
  }),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins }))
vi.mock('@anthropic-ai/sdk', () => ({ default: class { apiKey: string | undefined; constructor(o?: { apiKey?: string }) { this.apiKey = o?.apiKey } } }))

import {
  callWithSlotFailover, getKeyPoolView, isSlotExhausted, labelsWithSlotNames, loadSlotOrder, normalizeSlotLabel, pickKeySlot, setFirstSlot, setSlotLabel, slotCandidates,
  slotFatalReasonOfCode, slotFatalReasonOfError, slotOrderFromRows, slotStatus,
  type KeySlot,
} from '../key-pool'
import { poolEnabled, resetClientCache } from '../keys'
import { reserveReviewRun, reserveRuns } from '../budget'

const slot = (n: 1 | 2, over: Partial<KeySlot> = {}): KeySlot => ({
  slot: n, label: `Account ${n}`, capUsd: 200, enabled: true, configured: true, exhaustedAt: null, exhaustedReason: null, monthResetsOn: null, ...over,
})
const MONTH = '2026-11'
const pick = (spend1: number, spend2: number, slots: KeySlot[], estimateUsd = 0) =>
  pickKeySlot({ spendBySlot: { 1: spend1, 2: spend2 }, slots, monthPht: MONTH, estimateUsd })

beforeEach(() => {
  table.rows = undefined; table.error = null; table.updateError = null; table.updates = []; table.slotRows = []
  rpc.mockReset()
  notifyAdmins.mockClear()
  resetClientCache()
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-one')
  vi.stubEnv('ANTHROPIC_API_KEY_2', 'sk-ant-test-two')
  vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
})

describe('pickKeySlot', () => {
  it('slot 1 under its cap -> slot 1', () => {
    expect(pick(10, 0, [slot(1), slot(2)])).toEqual({ slot: 1 })
  })
  it('slot 1 at $199.90 with a $0.20 estimate -> slot 2', () => {
    expect(pick(199.9, 0, [slot(1), slot(2)], 0.2)).toEqual({ slot: 2 })
  })
  it('an estimate that lands exactly on the cap still fits', () => {
    expect(pick(199.8, 0, [slot(1), slot(2)], 0.2)).toEqual({ slot: 1 })
  })
  it('both capped -> all_capped', () => {
    expect(pick(200, 200, [slot(1), slot(2)], 0.01)).toEqual({ slot: null, reason: 'all_capped' })
  })
  it('slot 2 key missing -> only slot 1 is used, never slot 2', () => {
    const slots = [slot(1), slot(2, { configured: false })]
    expect(pick(10, 0, slots)).toEqual({ slot: 1 })
    expect(pick(200, 0, slots, 1)).toEqual({ slot: null, reason: 'all_capped' })
  })
  it('nothing configured or enabled -> none_configured', () => {
    expect(pick(0, 0, [slot(1, { configured: false }), slot(2, { configured: false })])).toEqual({ slot: null, reason: 'none_configured' })
    expect(pick(0, 0, [slot(1, { enabled: false }), slot(2, { enabled: false })])).toEqual({ slot: null, reason: 'none_configured' })
  })
  it('an exhausted slot is skipped; both exhausted -> all_exhausted', () => {
    const gone = { exhaustedAt: '2026-11-05T01:00:00Z', exhaustedReason: 'credit_exhausted' as const, monthResetsOn: '2026-12-01' }
    expect(pick(0, 0, [slot(1, gone), slot(2)])).toEqual({ slot: 2 })
    expect(pick(0, 0, [slot(1, gone), slot(2, gone)])).toEqual({ slot: null, reason: 'all_exhausted' })
  })
  it('month rollover clears exhaustion (and the per-month spend starts from zero)', () => {
    const gone = { exhaustedAt: '2026-11-05T01:00:00Z', exhaustedReason: 'credit_exhausted' as const, monthResetsOn: '2026-12-01' }
    expect(isSlotExhausted(slot(1, gone), '2026-11')).toBe(true)
    expect(isSlotExhausted(slot(1, gone), '2026-12')).toBe(false)
    expect(pickKeySlot({ spendBySlot: { 1: 0, 2: 0 }, slots: [slot(1, gone), slot(2, gone)], monthPht: '2026-12' })).toEqual({ slot: 1 })
  })
  it('honours a preference order', () => {
    expect(pickKeySlot({ spendBySlot: { 1: 0, 2: 0 }, slots: [slot(1), slot(2)], monthPht: MONTH, prefer: [2, 1] })).toEqual({ slot: 2 })
  })
})

describe('slotStatus', () => {
  it('reports active / capped / exhausted / disabled / not_configured', () => {
    expect(slotStatus(slot(1), 10, MONTH)).toBe('active')
    expect(slotStatus(slot(1), 200, MONTH)).toBe('capped')
    expect(slotStatus(slot(1, { exhaustedAt: 'x', monthResetsOn: '2026-12-01' }), 10, MONTH)).toBe('exhausted')
    expect(slotStatus(slot(1, { enabled: false }), 10, MONTH)).toBe('disabled')
    expect(slotStatus(slot(2, { configured: false }), 10, MONTH)).toBe('not_configured')
  })
})

describe('single-key installs are unchanged', () => {
  beforeEach(() => { vi.stubEnv('ANTHROPIC_API_KEY_2', '') })

  it('the pool is off and offers no slots', async () => {
    expect(poolEnabled()).toBe(false)
    expect(await slotCandidates()).toEqual([])
  })
  it('the pool off reads nothing: no order lookup, an explicit preference is ignored, the stored order is not consulted', async () => {
    table.rows = [{ slot: 1, priority: 2 }, { slot: 2, priority: 1 }]
    expect(await slotCandidates(2)).toEqual([])
    expect(await slotCandidates()).toEqual([])
  })
  it('the original, unslotted reservation RPCs are used', async () => {
    rpc.mockImplementation(async (name: string) => {
      if (name === 'ai_grammar_reserve') return { data: [{ idx: 0, run_id: 'r1' }], error: null }
      if (name === 'ai_grammar_reserve_review') return { data: [{ status: 'reserved', run_id: 'r2' }], error: null }
      return { data: null, error: null }
    })
    const item = { kind: 'uir' as const, reportId: 'x', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 0.1, sentTexts: {} }
    expect(await reserveRuns('review', null, [item])).toEqual({ status: 'reserved', runIds: ['r1'] })
    expect(await reserveReviewRun('u', item)).toEqual({ status: 'reserved', runId: 'r2' })
    const names = rpc.mock.calls.map((c) => c[0])
    expect(names).not.toContain('ai_grammar_reserve_slotted')
    expect(names).not.toContain('ai_grammar_reserve_review_slotted')
  })
  it('callWithSlotFailover is one plain call with no client override', async () => {
    const call = vi.fn(async () => ({ ok: false, errorCode: 'credit_exhausted' }))
    const out = await callWithSlotFailover({ runId: 'r', slot: null, call })
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith(undefined)
    expect(out.slot).toBeNull()
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('key pool on (ANTHROPIC_API_KEY_2 set)', () => {
  it('offers slots 1 then 2, or the preferred slot first', async () => {
    expect(poolEnabled()).toBe(true)
    expect(await slotCandidates()).toEqual([1, 2])
    expect(await slotCandidates(2)).toEqual([2, 1])
  })
  it('offers the stored "use first" order; an explicit preferSlot still wins', async () => {
    table.rows = [{ slot: 1, priority: 2 }, { slot: 2, priority: 1 }]
    expect(await slotCandidates()).toEqual([2, 1])
    expect(await slotCandidates(1)).toEqual([1, 2])
    expect(await slotCandidates(2)).toEqual([2, 1])
  })
  it('an unreadable or odd stored order falls back to slot 1 then 2', async () => {
    table.error = { message: 'column priority does not exist' }
    expect(await slotCandidates()).toEqual([1, 2])
    table.error = null
    table.rows = [{ slot: 1, priority: 1 }, { slot: 2, priority: 1 }]
    expect(await slotCandidates()).toEqual([1, 2])
  })
  it('the reservation RPCs get the stored order (slot 2 first)', async () => {
    table.rows = [{ slot: 1, priority: 2 }, { slot: 2, priority: 1 }]
    rpc.mockImplementation(async (name: string) => {
      if (name === 'ai_grammar_reserve_slotted') return { data: [{ idx: 0, run_id: 'r1', key_slot: 2 }], error: null }
      if (name === 'ai_grammar_reserve_review_slotted') return { data: [{ status: 'reserved', run_id: 'r2', key_slot: 2 }], error: null }
      return { data: null, error: null }
    })
    const item = { kind: 'ci' as const, reportId: 'x', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 0.1, sentTexts: {} }
    await reserveRuns('review', null, [item])
    await reserveReviewRun('u', item)
    expect(rpc.mock.calls.find((c) => c[0] === 'ai_grammar_reserve_slotted')![1].p_slots).toEqual([2, 1])
    expect(rpc.mock.calls.find((c) => c[0] === 'ai_grammar_reserve_review_slotted')![1].p_slots).toEqual([2, 1])
    // A fallback-model reservation that names the run's own slot keeps it first, whatever the stored order.
    await reserveRuns('review', null, [item], { preferSlot: 1 })
    expect(rpc.mock.calls.filter((c) => c[0] === 'ai_grammar_reserve_slotted')[1][1].p_slots).toEqual([1, 2])
  })
  it('a second key equal to the first is not a pool', () => {
    vi.stubEnv('ANTHROPIC_API_KEY_2', 'sk-ant-test-one')
    expect(poolEnabled()).toBe(false)
  })
  it('reservations go through the slotted RPCs and report the slot', async () => {
    rpc.mockImplementation(async (name: string) => {
      if (name === 'ai_grammar_reserve_slotted') return { data: [{ idx: 0, run_id: 'r1', key_slot: 2 }], error: null }
      if (name === 'ai_grammar_reserve_review_slotted') return { data: [{ status: 'reserved', run_id: 'r2', key_slot: 2 }], error: null }
      return { data: null, error: null }
    })
    const item = { kind: 'uir' as const, reportId: 'x', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 0.1, sentTexts: {} }
    expect(await reserveRuns('review', null, [item])).toEqual({ status: 'reserved', runIds: ['r1'], keySlot: 2 })
    expect(await reserveReviewRun('u', item)).toEqual({ status: 'reserved', runId: 'r2', keySlot: 2 })
    const slotted = rpc.mock.calls.find((c) => c[0] === 'ai_grammar_reserve_slotted')![1]
    expect(slotted.p_slots).toEqual([1, 2])
  })
  it('nothing admitted by any slot reads as paused', async () => {
    rpc.mockResolvedValue({ data: [], error: null })
    const item = { kind: 'ci' as const, reportId: 'x', filingToken: null, model: 'm', fieldCount: 1, estimatedCostUsd: 0.1, sentTexts: {} }
    expect(await reserveRuns('review', null, [item])).toEqual({ status: 'paused' })
  })
})

describe('the use-first order', () => {
  const slots = (over: Partial<Record<1 | 2, Partial<KeySlot>>> = {}) => [slot(1, over[1]), slot(2, over[2])]
  const pickOrdered = (spend1: number, spend2: number, s: KeySlot[], estimateUsd = 0) =>
    pickKeySlot({ spendBySlot: { 1: spend1, 2: spend2 }, slots: s, monthPht: MONTH, estimateUsd, prefer: [2, 1] })

  it('slot 2 first: used while it has room, even though slot 1 is open', () => {
    expect(pickOrdered(0, 0, slots())).toEqual({ slot: 2 })
  })
  it('slot 2 first falls back to slot 1 when 2 is capped, exhausted or switched off', () => {
    expect(pickOrdered(0, 200.01, slots())).toEqual({ slot: 1 })
    expect(pickOrdered(0, 0, slots({ 2: { exhaustedAt: '2026-11-03T00:00:00Z', exhaustedReason: 'credit_exhausted', monthResetsOn: '2026-12-01' } }))).toEqual({ slot: 1 })
    expect(pickOrdered(0, 0, slots({ 2: { enabled: false } }))).toEqual({ slot: 1 })
    expect(pickOrdered(0, 0, slots({ 2: { configured: false } }))).toEqual({ slot: 1 })
  })
  it('slot 2 first with both unavailable reports why, in the same order of reasons', () => {
    expect(pickOrdered(200.01, 200.01, slots())).toEqual({ slot: null, reason: 'all_capped' })
  })
  it('the estimate counts: slot 2 first but without room for it -> slot 1', () => {
    expect(pickOrdered(0, 199.9, slots(), 0.2)).toEqual({ slot: 1 })
  })
  it('slotOrderFromRows needs both slots once with priorities 1 and 2', () => {
    expect(slotOrderFromRows([{ slot: 1, priority: 1 }, { slot: 2, priority: 2 }])).toEqual([1, 2])
    expect(slotOrderFromRows([{ slot: 2, priority: 1 }, { slot: 1, priority: 2 }])).toEqual([2, 1])
    expect(slotOrderFromRows([{ slot: '2', priority: '1' }, { slot: '1', priority: '2' }])).toEqual([2, 1])
    for (const bad of [null, undefined, [], [{ slot: 1, priority: 1 }], [{ slot: 1, priority: 1 }, { slot: 1, priority: 2 }],
      [{ slot: 1, priority: 1 }, { slot: 2, priority: 1 }], [{ slot: 1, priority: 3 }, { slot: 2, priority: 1 }], [{ slot: 1 }, { slot: 2 }]]) {
      expect(slotOrderFromRows(bad)).toBeNull()
    }
  })
  it('loadSlotOrder reads the stored order and never throws', async () => {
    table.rows = [{ slot: 2, priority: 1 }, { slot: 1, priority: 2 }]
    expect(await loadSlotOrder()).toEqual([2, 1])
    table.error = { message: 'boom' }
    expect(await loadSlotOrder()).toEqual([1, 2])
  })
  it('getKeyPoolView carries the stored order and picks by it, falling back when the first is capped', async () => {
    const row = (n: number) => ({ slot: n, label: `Account ${n}`, cap_usd: 200, enabled: true, exhausted_at: null, exhausted_reason: null, month_resets_on: null })
    table.slotRows = [row(1), row(2)]
    table.rows = [{ slot: 1, priority: 2 }, { slot: 2, priority: 1 }]
    const spend = (s1: number, s2: number) => rpc.mockImplementation(async (name: string) => (
      name === 'ai_grammar_slot_spend' ? { data: [{ slot: 1, spend_usd: s1 }, { slot: 2, spend_usd: s2 }], error: null } : { data: null, error: null }))
    spend(0, 0)
    const open = await getKeyPoolView(0, '2026-11-15')
    expect(open?.order).toEqual([2, 1])
    expect(open?.pick).toEqual({ slot: 2 })
    spend(0, 250)
    expect((await getKeyPoolView(0, '2026-11-15'))?.pick).toEqual({ slot: 1 })
    table.rows = undefined // order unreadable -> Account 1 first, as before
    spend(0, 0)
    const dflt = await getKeyPoolView(0, '2026-11-15')
    expect(dflt?.order).toEqual([1, 2])
    expect(dflt?.pick).toEqual({ slot: 1 })
  })
  it('names the accounts by their stored labels in pool mode only', () => {
    const base = { main: 'Account 1', uir: 'Account 2' }
    const view = { enabled: true, slots: [{ slot: 1 as const, label: 'Personal' }, { slot: 2 as const, label: 'eaglewatch9002' }] } as Parameters<typeof labelsWithSlotNames>[1]
    expect(labelsWithSlotNames(base, view)).toEqual({ main: 'Personal', uir: 'eaglewatch9002' })
    expect(labelsWithSlotNames(base, { ...view!, enabled: false })).toEqual(base)
    expect(labelsWithSlotNames(base, null)).toEqual(base)
  })
})

describe('naming and ordering the accounts', () => {
  it('normalizeSlotLabel trims and accepts 1 to 40 characters', () => {
    expect(normalizeSlotLabel('  eaglewatch9002 ')).toBe('eaglewatch9002')
    expect(normalizeSlotLabel('x')).toBe('x')
    expect(normalizeSlotLabel('a'.repeat(40))).toBe('a'.repeat(40))
  })
  it('normalizeSlotLabel rejects blank, over-long, control-character and non-string input', () => {
    for (const bad of ['', '   ', '\t', 'a'.repeat(41), 'bad\nname', 'bad\u0000name', null, undefined, 5]) expect(normalizeSlotLabel(bad)).toBeNull()
  })
  it('normalizeSlotLabel rejects format and C1 control characters, and a name that is only invisible', () => {
    for (const bad of ['\u200B', '\u200B\u200B\u200B', 'bad\u202Ename', '\u202E', 'bad\u0085name', 'bad\u009Fname', 'bad\uFEFFname']) expect(normalizeSlotLabel(bad)).toBeNull()
  })
  it('normalizeSlotLabel rejects default-ignorable and blank-looking characters outside Cc/Cf (Hangul fillers, variation selectors, CGJ, Braille blank)', () => {
    for (const bad of ['\u3164', '\u115F', '\u1160', '\uFFA0', '\u2800', '\u034F', '\uFE0F', 'bad\u3164name', 'Personal\uFE0F', 'Personal\u034F', '\u2800\u2800']) expect(normalizeSlotLabel(bad)).toBeNull()
  })
  it('normalizeSlotLabel collapses runs of internal whitespace before the length check', () => {
    expect(normalizeSlotLabel('Team   Alpha  \u00A0 Two')).toBe('Team Alpha Two')
    expect(normalizeSlotLabel('a' + ' '.repeat(60) + 'b')).toBe('a b')
  })
  it('setSlotLabel refuses a name that differs from the other account\'s only by invisible characters', async () => {
    table.rows = [{ slot: 1, label: 'Personal' }, { slot: 2, label: 'Account 2' }]
    expect(await setSlotLabel(2, 'Personal\u200B', 'u1')).toEqual({ ok: false, error: 'Enter a name of 1 to 40 characters.' })
    expect(await setSlotLabel(2, 'Personal\uFE0F', 'u1')).toEqual({ ok: false, error: 'Enter a name of 1 to 40 characters.' })
    expect(await setSlotLabel(2, 'Personal\u034F', 'u1')).toEqual({ ok: false, error: 'Enter a name of 1 to 40 characters.' })
    expect(await setSlotLabel(2, '  PERSONAL ', 'u1')).toEqual({ ok: false, error: 'The other account already has that name.' })
    expect(table.updates).toEqual([])
  })
  it('setSlotLabel maps a unique-index violation (a concurrent rename to the same name) to the same-name message', async () => {
    table.rows = [{ slot: 1, label: 'Account 1' }, { slot: 2, label: 'Account 2' }]
    table.updateError = { code: '23505', message: 'duplicate key value violates unique constraint "ai_grammar_key_slots_label_key"' }
    expect(await setSlotLabel(2, 'Company', 'u1')).toEqual({ ok: false, error: 'The other account already has that name.' })
  })
  it('setSlotLabel refuses a bad name with the fixed message and writes nothing', async () => {
    expect(await setSlotLabel(2, '   ', 'u1')).toEqual({ ok: false, error: 'Enter a name of 1 to 40 characters.' })
    expect(await setSlotLabel(2, 'a'.repeat(41), 'u1')).toEqual({ ok: false, error: 'Enter a name of 1 to 40 characters.' })
    expect(table.updates).toEqual([])
  })
  it('setSlotLabel refuses the other account\'s name (any case)', async () => {
    table.rows = [{ slot: 1, label: 'Personal' }, { slot: 2, label: 'Account 2' }]
    expect(await setSlotLabel(2, ' personal ', 'u1')).toEqual({ ok: false, error: 'The other account already has that name.' })
    expect(table.updates).toEqual([])
  })
  it('setSlotLabel writes the trimmed name for that slot and reports before/after', async () => {
    table.rows = [{ slot: 1, label: 'Account 1' }, { slot: 2, label: 'Account 2' }]
    const r = await setSlotLabel(2, '  eaglewatch9002 ', 'u1')
    expect(r).toEqual({ ok: true, before: 'Account 2', after: 'eaglewatch9002' })
    expect(table.updates).toHaveLength(1)
    expect(table.updates[0]).toMatchObject({ col: 'slot', value: 2, patch: { label: 'eaglewatch9002', updated_by: 'u1' } })
  })
  it('setSlotLabel turns a failed write into a fixed message', async () => {
    table.rows = [{ slot: 1, label: 'Account 1' }, { slot: 2, label: 'Account 2' }]
    table.updateError = { message: 'db down: secret detail' }
    expect(await setSlotLabel(1, 'Main', 'u1')).toEqual({ ok: false, error: 'Could not save the name. Try again in a moment.' })
  })
  it('setFirstSlot swaps through the one RPC and reports the order before and after', async () => {
    table.rows = [{ slot: 1, priority: 1 }, { slot: 2, priority: 2 }]
    rpc.mockResolvedValue({ data: true, error: null })
    expect(await setFirstSlot(2, 'u1')).toEqual({ ok: true, before: [1, 2], after: [2, 1] })
    expect(rpc).toHaveBeenCalledWith('ai_grammar_set_first_slot', { p_slot: 2, p_user: 'u1' })
  })
  it('setFirstSlot turns a failed RPC into a fixed message', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'function does not exist' } })
    expect(await setFirstSlot(2, 'u1')).toEqual({ ok: false, error: 'Could not save the order. Try again in a moment.' })
  })
})

describe('failover', () => {
  const credit = { ok: false as const, errorCode: 'credit_exhausted' }
  const good = { ok: true as const }

  it('credit error on slot 1 -> slot 1 exhausted, the run moved, the call retried once on slot 2, one notice', async () => {
    rpc.mockImplementation(async (name: string) => {
      if (name === 'ai_grammar_key_slot_mark_exhausted') return { data: true, error: null }
      if (name === 'ai_grammar_move_run_slot') return { data: true, error: null }
      return { data: null, error: null }
    })
    const clients: unknown[] = []
    const call = vi.fn(async (client: unknown) => { clients.push((client as { apiKey?: string }).apiKey); return clients.length === 1 ? credit : good })
    const out = await callWithSlotFailover({ runId: 'run-1', slot: 1, call })
    expect(clients).toEqual(['sk-ant-test-one', 'sk-ant-test-two'])
    expect(out).toEqual({ result: good, slot: 2 })
    expect(rpc).toHaveBeenCalledWith('ai_grammar_key_slot_mark_exhausted', { p_slot: 1, p_reason: 'credit_exhausted' })
    expect(rpc).toHaveBeenCalledWith('ai_grammar_move_run_slot', { p_run: 'run-1', p_to: 2 })
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'ai_grammar.key_exhausted', payload: { slot: 1, reason: 'credit_exhausted' } })
  })
  it('a slot already marked by another call sends no second notice', async () => {
    rpc.mockImplementation(async (name: string) => (name === 'ai_grammar_key_slot_mark_exhausted' ? { data: false, error: null } : { data: true, error: null }))
    const call = vi.fn(async (_c: unknown) => (call.mock.calls.length === 1 ? credit : good))
    await callWithSlotFailover({ runId: 'r', slot: 1, call })
    expect(notifyAdmins).not.toHaveBeenCalled()
  })
  it('an ordinary failure stays on its slot: no mark, no retry', async () => {
    const call = vi.fn(async () => ({ ok: false as const, errorCode: 'timeout' }))
    const out = await callWithSlotFailover({ runId: 'r', slot: 1, call })
    expect(call).toHaveBeenCalledTimes(1)
    expect(out.slot).toBe(1)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('the other slot has no room: the original failure is returned, no second call', async () => {
    rpc.mockImplementation(async (name: string) => (name === 'ai_grammar_move_run_slot' ? { data: false, error: null } : { data: true, error: null }))
    const call = vi.fn(async () => credit)
    const out = await callWithSlotFailover({ runId: 'r', slot: 1, call })
    expect(call).toHaveBeenCalledTimes(1)
    expect(out).toEqual({ result: credit, slot: 1 })
  })
  it('both accounts refused: both are marked, the second failure is returned, only two calls are made', async () => {
    rpc.mockResolvedValue({ data: true, error: null })
    const call = vi.fn(async () => credit)
    const out = await callWithSlotFailover({ runId: 'r', slot: 1, call })
    expect(call).toHaveBeenCalledTimes(2)
    expect(out.slot).toBe(2)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_key_slot_mark_exhausted', { p_slot: 2, p_reason: 'credit_exhausted' })
  })
})

describe('error classification', () => {
  it('maps the call error codes', () => {
    expect(slotFatalReasonOfCode('credit_exhausted')).toBe('credit_exhausted')
    expect(slotFatalReasonOfCode('auth')).toBe('auth')
    expect(slotFatalReasonOfCode('billing_denied')).toBe('billing_denied')
    for (const c of ['permission_denied', 'rate_limited', 'timeout', 'bad_request', 'overloaded', null, undefined]) expect(slotFatalReasonOfCode(c)).toBeNull()
  })
  it('maps a thrown batch-create error by status', () => {
    expect(slotFatalReasonOfError({ status: 401, message: 'x' })).toBe('auth')
    expect(slotFatalReasonOfError({ status: 403, message: 'Your billing is blocked' })).toBe('billing_denied')
    expect(slotFatalReasonOfError({ status: 400, message: 'Your credit balance is too low to access the API' })).toBe('credit_exhausted')
    expect(slotFatalReasonOfError({ status: 403, message: 'permission_error' })).toBeNull()
    expect(slotFatalReasonOfError({ status: 400, message: 'invalid request' })).toBeNull()
    expect(slotFatalReasonOfError(new Error('boom'))).toBeNull()
  })
})
