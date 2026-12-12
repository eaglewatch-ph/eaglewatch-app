// UIR → McDo form row actions (plan Task 11). Synthetic data only. The fake DB implements the semantics of
// mcdo_transition (expected state + input_rev compare-and-set, patch applied) over plain objects.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import formDef from '../../../../../../../lib/mcdo-form/__tests__/fixtures/form-def.synthetic.json'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const assertSaUirAccess = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn(async () => ({ ok: true })))
const logAuditEvent = vi.hoisted(() => vi.fn(async () => undefined))
const revalidatePath = vi.hoisted(() => vi.fn())

type Row = Record<string, any>
const db = vi.hoisted(() => ({
  uirs: new Map<string, Record<string, any>>(),
  sends: new Map<string, Record<string, any>>(),
  receipts: [] as Array<{ response_id: string; uir_id: string; source: string }>,
  attempts: [] as Array<Record<string, any>>,
  definition: null as unknown,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, any> }>,
  /** Runs inside the next mcdo_transition before it compares: a competing writer landing between read and write. */
  beforeTransition: null as null | (() => void),
  /** Any direct table write (insert/delete): the receipt paths must go through their RPCs instead. */
  directWrites: [] as string[],
  rpcError: null as null | { code: string },
  transitionError: null as null | { code: string },
  /** What the mcdo_set_uir_store fake answers per report (default 'ok'); an 'ok' writes the pick like the real RPC. */
  pickAnswers: {} as Record<string, string>,
  pickRpcError: null as null | { code: string },
}))

vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })) }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin, assertSaUirAccess }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit, requireSectionView }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent }))

function builder(table: string) {
  const filters: Array<[string, unknown]> = []
  let inIds: string[] | null = null
  let op: 'select' | 'insert' | 'delete' = 'select'
  const rows = (): Row[] => {
    if (table === 'guard_uirs') return [...db.uirs.values()]
    if (table === 'uir_mcdo_sends') return [...db.sends.values()]
    if (table === 'mcdo_receipts') return db.receipts as Row[]
    if (table === 'uir_mcdo_attempts') return db.attempts as Row[]
    if (table === 'mcdo_form_targets') return db.definition ? [{ target: 'mcdo', definition: db.definition }] : [{ target: 'mcdo', definition: null }]
    return []
  }
  const matching = () =>
    rows().filter((r) => filters.every(([c, v]) => r[c] === v) && (inIds === null || inIds.includes(r.id ?? r.uir_id)))
  const c: any = {
    select: () => c,
    insert: (_r: Row) => { op = 'insert'; return c },
    delete: () => { op = 'delete'; return c },
    eq: (col: string, v: unknown) => { filters.push([col, v]); return c },
    is: (col: string, v: unknown) => { filters.push([col, v === null ? (undefined as unknown) : v]); return c },
    in: (_col: string, ids: string[]) => { inIds = ids; return c },
    order: () => c,
    limit: () => c,
    range: async () => ({ data: matching().map((r) => ({ ...r })), error: null, status: 200 }),
    maybeSingle: async () => {
      const m = matching()[0]
      return { data: m ? { ...m } : null, error: null }
    },
    then: (resolve: (v: unknown) => void) => {
      if (op === 'insert') {
        db.directWrites.push(`insert ${table}`)
        return resolve({ error: null })
      }
      if (op === 'delete') {
        db.directWrites.push(`delete ${table}`)
        return resolve({ error: null })
      }
      return resolve({ data: matching().map((r) => ({ ...r })), error: null, status: 200 })
    },
  }
  return c
}

const fakeClient = {
  from: (table: string) => builder(table),
  rpc: async (fn: string, args: Record<string, any>) => {
    db.rpcCalls.push({ fn, args })
    if (fn === 'mcdo_clear_duplicate' || fn === 'mcdo_resolve_uncertain_sent') {
      db.beforeTransition?.()
      db.beforeTransition = null
      if (db.rpcError) return { data: null, error: db.rpcError }
      // Mirrors the SQL: state + rev check, then the receipt rules, all-or-nothing.
      const r = db.sends.get(args.p_uir)
      const want = fn === 'mcdo_clear_duplicate' ? 'skipped_duplicate' : 'uncertain'
      if (!r || r.state !== want || (args.p_expected_input_rev != null && r.input_rev !== args.p_expected_input_rev)) return { data: 'stale', error: null }
      const own = db.receipts.find((x) => x.uir_id === args.p_uir)
      if (fn === 'mcdo_clear_duplicate') {
        if (own && own.source !== 'duplicate') return { data: 'receipt_not_duplicate', error: null }
        db.receipts = db.receipts.filter((x) => x.uir_id !== args.p_uir)
        Object.assign(r, { state: 'received', duplicate_cleared_by: args.p_actor, duplicate_response_id: null })
        return { data: 'ok', error: null }
      }
      if (!/^[0-9]{1,12}$/.test(args.p_response_id)) return { data: 'invalid_response_id', error: null }
      if (own) return { data: 'receipt_exists', error: null }
      if (db.receipts.some((x) => x.response_id === args.p_response_id)) return { data: 'response_in_use', error: null }
      Object.assign(r, { state: 'sent', response_id: args.p_response_id, sent_at: 'now' })
      db.receipts.push({ response_id: args.p_response_id, uir_id: args.p_uir, source: 'manual' })
      return { data: 'ok', error: null }
    }
    if (fn === 'mcdo_resolve_uncertain_not_sent') {
      db.beforeTransition?.()
      db.beforeTransition = null
      if (db.rpcError || db.transitionError) return { data: null, error: db.rpcError ?? db.transitionError }
      // Mirrors the SQL: state + rev check, then the attempt compare (db.attempts is newest first, as the real query orders it) AT the write.
      const r = db.sends.get(args.p_uir)
      if (!r || r.state !== 'uncertain' || (args.p_expected_input_rev != null && r.input_rev !== args.p_expected_input_rev)) return { data: 'stale', error: null }
      const latest = db.attempts.find((x) => x.uir_id === args.p_uir && x.target === 'mcdo')
      if (args.p_check_attempt && (latest?.id ?? null) !== args.p_expected_attempt) return { data: 'stale', error: null }
      Object.assign(r, { state: 'received', claim_id: null, claimed_at: null, last_error_code: null, next_attempt_at: null })
      return { data: 'ok', error: null }
    }
    if (fn === 'mcdo_set_uir_store') {
      if (db.pickRpcError) return { data: null, error: db.pickRpcError }
      const answer = db.pickAnswers[args.p_uir_id] ?? 'ok'
      if (answer === 'ok') {
        const u = db.uirs.get(args.p_uir_id)
        if (u) u.mcdo_store_id = args.p_store_id
      }
      return { data: answer, error: null }
    }
    if (fn !== 'mcdo_transition') return { data: null, error: null }
    db.beforeTransition?.()
    db.beforeTransition = null
    if (db.transitionError) return { data: null, error: db.transitionError }
    const r = db.sends.get(args.p_uir)
    if (!r) return { data: false, error: null }
    if (args.p_expected_state && !args.p_expected_state.includes(r.state)) return { data: false, error: null }
    if (args.p_expected_input_rev != null && r.input_rev !== args.p_expected_input_rev) return { data: false, error: null }
    Object.assign(r, args.p_patch ?? {}, { state: args.p_to })
    return { data: true, error: null }
  },
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient }))

import { gate } from '@/lib/rate-limit/wrap'
import {
  sendAnyway,
  retrySend,
  confirmHeldTypes,
  resolveUncertain,
  clearDuplicate,
  sendWithoutTidy,
  loadMcdoPanel,
  bulkAttentionAction,
  saveHeldStores,
  setUirMcdoStore,
} from '../actions'

const ADMIN = { userId: 'admin-1', isAdmin: true, roles: ['super_admin'], storeIds: [], detachmentIds: [] }
const SA = { userId: 'sa-1', isAdmin: false, roles: ['sa'], storeIds: ['store-1'], detachmentIds: ['det-1'] }
const FAILED = "Couldn't save that. Try again."
const STALE = 'This report changed while you were deciding. Reload and try again.'

function seed(id: string, state: string, extra: Row = {}, uir: Row = {}) {
  db.uirs.set(id, { id, store_id: 'store-1', detachment_id: 'det-1', deleted_at: undefined, ...uir })
  db.sends.set(id, {
    uir_id: id, state, input_rev: 3, hold_reasons: [], chain_group: null, repeat_of_uir_id: null,
    ai_suggested_type: null, ai_type_asked_at: null, override_mcdo_type: null, force_send: false, response_id: null, ...extra,
  })
}

beforeEach(() => {
  db.uirs.clear()
  db.sends.clear()
  db.receipts = []
  db.attempts = []
  db.definition = formDef
  db.rpcCalls = []
  db.beforeTransition = null
  db.directWrites = []
  db.rpcError = null
  db.transitionError = null
  db.pickAnswers = {}
  db.pickRpcError = null
  requireSaOrAdmin.mockReset().mockResolvedValue(ADMIN)
  assertSaUirAccess.mockReset().mockImplementation((a: any, s: string | null, d: string | null) =>
    a.isAdmin || (!!s && a.storeIds.includes(s)) || (!!d && a.detachmentIds.includes(d)))
  requireSectionEdit.mockReset().mockResolvedValue({ ok: true, access: { isAdmin: true } })
  logAuditEvent.mockClear()
  revalidatePath.mockClear()
})

describe('scope and role gates (h13: denials throw)', () => {
  it('an SA outside the UIR scope is denied with a throw, and nothing is written', async () => {
    seed('u1', 'skipped_repeat', { repeat_of_uir_id: 'u0', chain_group: 'g' }, { store_id: 'store-9', detachment_id: 'det-9' })
    requireSaOrAdmin.mockResolvedValue(SA)
    await expect(sendAnyway('u1')).rejects.toThrow(/forbidden/i)
    await expect(confirmHeldTypes([{ uirId: 'u1', mcdoType: 'Robbery' }])).rejects.toThrow(/forbidden/i)
    expect(db.rpcCalls).toHaveLength(0)
  })

  // R1-F1: every action here is a service-role write; a covered-site row filed from one of the SA's OWN stores (own store arm,
  // not their detachment) is refused, an own row still works.
  it('a covered-site row reached through the own store arm is denied with a throw, nothing written', async () => {
    seed('u1', 'skipped_repeat', { repeat_of_uir_id: 'u0', chain_group: 'g' }, { store_id: 'store-1', detachment_id: 'det-covered' })
    requireSaOrAdmin.mockResolvedValue(SA)
    await expect(sendAnyway('u1')).rejects.toThrow(/forbidden/i)
    await expect(confirmHeldTypes([{ uirId: 'u1', mcdoType: 'Robbery' }])).rejects.toThrow(/forbidden/i)
    expect(db.rpcCalls).toHaveLength(0)
  })

  it.each([
    ['retrySend', () => retrySend('u1')],
    ['resolveUncertain', () => resolveUncertain('u1', { kind: 'not_sent', attemptId: null })],
    ['clearDuplicate', () => clearDuplicate('u1', 'matched by mistake')],
    ['sendWithoutTidy', () => sendWithoutTidy('u1', 'AI keeps failing on this one')],
  ])('%s by an SA in scope is denied with a throw', async (_n, call) => {
    seed('u1', 'failed')
    requireSaOrAdmin.mockResolvedValue(SA)
    await expect(call()).rejects.toThrow(/forbidden/i)
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('an admin whose classification is read-only on reports-sa is denied with a throw', async () => {
    seed('u1', 'failed')
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(retrySend('u1')).rejects.toThrow(/read-only/i)
    expect(db.rpcCalls).toHaveLength(0)
  })
})

describe('sendAnyway', () => {
  it('moves a repeat to received with force_send, dirties its chain group, audits, revalidates', async () => {
    seed('u1', 'skipped_repeat', { repeat_of_uir_id: 'u0', chain_group: 'det-1|blue|Robbery' })
    requireSaOrAdmin.mockResolvedValue(SA)
    const r = await sendAnyway('u1')
    expect(r).toEqual({ ok: true, data: { uirId: 'u1' } })
    const send = db.sends.get('u1')!
    expect(send.state).toBe('received')
    expect(send.force_send).toBe(true)
    const t = db.rpcCalls.find((c) => c.fn === 'mcdo_transition')!
    expect(t.args).toMatchObject({ p_expected_state: ['skipped_repeat'], p_expected_input_rev: 3, p_to: 'received', p_actor: 'sa-1', p_source: 'sa' })
    expect(db.rpcCalls.find((c) => c.fn === 'mcdo_bump_chain_dirty')!.args).toEqual({ p_group: 'det-1|blue|Robbery' })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_send.send_anyway', resourceId: 'u1' }))
    expect(revalidatePath).toHaveBeenCalled()
  })

  it('a row that is not a repeat is { error }, no write', async () => {
    seed('u1', 'held', { hold_reasons: ['no_store_link'] })
    const r = await sendAnyway('u1')
    expect(r).toEqual({ error: expect.any(String) })
    expect(db.rpcCalls.filter((c) => c.fn === 'mcdo_transition')).toHaveLength(0)
  })

  it('a row that changed state between load and write is { error } with the fixed text', async () => {
    seed('u1', 'skipped_repeat', { repeat_of_uir_id: 'u0', chain_group: 'g' })
    db.beforeTransition = () => { db.sends.get('u1')!.state = 'queued' }
    expect(await sendAnyway('u1')).toEqual({ error: STALE })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(db.rpcCalls.find((c) => c.fn === 'mcdo_bump_chain_dirty')).toBeUndefined()
  })
})

describe('retrySend', () => {
  it('failed -> received with the failure flags cleared so the AI step runs again', async () => {
    seed('u1', 'failed', { last_error_code: 'rejected', next_attempt_at: '2026-11-13T00:00:00Z', ai_tidy: 'applied', ai_failures: 2 })
    expect(await retrySend('u1')).toEqual({ ok: true, data: { uirId: 'u1' } })
    const send = db.sends.get('u1')!
    expect(send).toMatchObject({ state: 'received', last_error_code: null, next_attempt_at: null, ai_tidy: null, ai_failures: 0, prepared_input_rev: null })
    expect(db.rpcCalls[0].args).toMatchObject({ p_actor: 'admin-1', p_source: 'admin' })
  })

  it('anything but failed is { error }', async () => {
    seed('u1', 'sent')
    expect(await retrySend('u1')).toEqual({ error: expect.any(String) })
    expect(db.sends.get('u1')!.state).toBe('sent')
  })

  it('a thrown RPC error returns the fixed retry text, not the exception text', async () => {
    seed('u1', 'failed')
    db.transitionError = { code: 'XX000' }
    const r = (await retrySend('u1')) as { error: string }
    expect(r.error).toMatch(/try again/i)
    expect(r.error).not.toMatch(/XX000/)
  })
})

describe('confirmHeldTypes', () => {
  beforeEach(() => {
    seed('a', 'held', { hold_reasons: ['held_type'] })
    seed('b', 'held', { hold_reasons: ['held_type'] })
  })

  it('stores the LIVE choice byte-exact, sets override_by, moves to received', async () => {
    const r = await confirmHeldTypes([{ uirId: 'a', mcdoType: 'fake bill detector' }, { uirId: 'b', mcdoType: 'Robbery' }])
    expect(r).toEqual({ ok: true, data: { confirmed: 2, stale: 0 } })
    expect(db.sends.get('a')).toMatchObject({ state: 'received', override_mcdo_type: 'Fake Bill Detector ', override_by: 'admin-1', hold_reasons: [] })
    expect(db.sends.get('b')).toMatchObject({ state: 'received', override_mcdo_type: 'Robbery' })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_send.confirm_types', metadata: expect.objectContaining({ count: 2 }) }))
  })

  it('dirties the chain group of each confirmed row so a stale repeat decision is recomputed', async () => {
    seed('c', 'held', { hold_reasons: ['held_type'], chain_group: 'det-1|red|CCTV' })
    seed('d', 'held', { hold_reasons: ['held_type'], chain_group: 'det-1|red|CCTV' })
    seed('e', 'held', { hold_reasons: ['held_type'], chain_group: null })
    const r = await confirmHeldTypes([{ uirId: 'c', mcdoType: 'Robbery' }, { uirId: 'd', mcdoType: 'Robbery' }, { uirId: 'e', mcdoType: 'Robbery' }])
    expect(r).toEqual({ ok: true, data: { confirmed: 3, stale: 0 } })
    const bumps = db.rpcCalls.filter((c) => c.fn === 'mcdo_bump_chain_dirty')
    expect(bumps.map((b) => b.args)).toEqual([{ p_group: 'det-1|red|CCTV' }])
  })

  it('a type that is not a live choice rejects the whole call before any write', async () => {
    const r = await confirmHeldTypes([{ uirId: 'a', mcdoType: 'Robbery' }, { uirId: 'b', mcdoType: 'Not a McDo type' }])
    expect(r).toEqual({ error: expect.stringMatching(/type/i) })
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('no stored definition for the McDo form is { error }', async () => {
    db.definition = null
    expect(await confirmHeldTypes([{ uirId: 'a', mcdoType: 'Robbery' }])).toEqual({ error: expect.any(String) })
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('more than 200 items, or none, is { error }', async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ uirId: `x${i}`, mcdoType: 'Robbery' }))
    expect(await confirmHeldTypes(many)).toEqual({ error: expect.stringMatching(/200/) })
    expect(await confirmHeldTypes([])).toEqual({ error: expect.any(String) })
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('exactly 200 is accepted (chunked reads, not one oversized filter)', async () => {
    const items = Array.from({ length: 200 }, (_, i) => {
      seed(`m${i}`, 'held', { hold_reasons: ['held_type'] })
      return { uirId: `m${i}`, mcdoType: 'Robbery' }
    })
    const r = await confirmHeldTypes(items)
    expect(r).toEqual({ ok: true, data: { confirmed: 200, stale: 0 } })
  })

  it('a row that is no longer held counts as stale; all stale is { error }', async () => {
    db.beforeTransition = () => { db.sends.get('a')!.state = 'queued' }
    const partial = await confirmHeldTypes([{ uirId: 'a', mcdoType: 'Robbery' }, { uirId: 'b', mcdoType: 'Robbery' }])
    expect(partial).toEqual({ ok: true, data: { confirmed: 1, stale: 1 } })
    db.sends.get('b')!.state = 'held'
    db.sends.get('a')!.state = 'sent'
    db.sends.get('b')!.state = 'sent'
    expect(await confirmHeldTypes([{ uirId: 'a', mcdoType: 'Robbery' }, { uirId: 'b', mcdoType: 'Robbery' }])).toEqual({ error: STALE })
  })

  it('a held row without the held_type reason is not confirmable', async () => {
    seed('c', 'held', { hold_reasons: ['no_store_link'] })
    expect(await confirmHeldTypes([{ uirId: 'c', mcdoType: 'Robbery' }])).toEqual({ error: STALE })
    expect(db.sends.get('c')!.state).toBe('held')
  })

  it('an SA may confirm inside their scope', async () => {
    requireSaOrAdmin.mockResolvedValue(SA)
    const r = await confirmHeldTypes([{ uirId: 'a', mcdoType: 'Robbery' }])
    expect(r).toEqual({ ok: true, data: { confirmed: 1, stale: 0 } })
    expect(db.rpcCalls[0].args).toMatchObject({ p_actor: 'sa-1', p_source: 'sa' })
  })
})

// Roving posts: the SA / admin picks the McDo store of a report (Held batch + UIR page). The pick RPC (mcdo_set_uir_store) owns the
// real decisions (list membership, locked rows, compare-and-set); these tests prove the action's gates and how it maps the answers.
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const U3 = '33333333-3333-4333-8333-333333333333'
const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const S2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const pickCalls = () => db.rpcCalls.filter((c) => c.fn === 'mcdo_set_uir_store')

describe('saveHeldStores', () => {
  beforeEach(() => {
    seed(U1, 'held', { hold_reasons: ['no_roving_pick'] })
    seed(U2, 'held', { hold_reasons: ['no_roving_pick'] })
  })

  it('throws for a caller without reports-sa edit and calls no RPC', async () => {
    // failure caught: a read-only admin re-pointing reports around the section gate
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }])).rejects.toThrow(/read-only/i)
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('an out-of-scope UIR in the batch denies the whole call, nothing saved', async () => {
    // failure caught: an SA re-pointing another site's report by adding its id to a batch
    seed(U3, 'held', { hold_reasons: ['no_roving_pick'] }, { store_id: 'store-9', detachment_id: 'det-9' })
    requireSaOrAdmin.mockResolvedValue(SA)
    await expect(saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }, { uirId: U3, expected: null, storeId: S1 }])).rejects.toThrow(/forbidden/i)
    expect(pickCalls()).toHaveLength(0)
  })

  it('an id the session read cannot see is skipped, never passed to the service-role RPC; a visible id still saves', async () => {
    // failure caught: RLS omits another site's report from the session read, so the scope loop never sees it and the admin-client RPC re-points it
    seed(U3, 'held', { hold_reasons: ['no_roving_pick'] }, { store_id: 'store-9', detachment_id: 'det-9' })
    db.uirs.delete(U3)   // the SA's session client does not return it
    requireSaOrAdmin.mockResolvedValue(SA)
    const r = await saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }, { uirId: U3, expected: null, storeId: S1 }])
    expect(pickCalls().map((c) => c.args.p_uir_id)).toEqual([U1])
    expect(r).toEqual({ ok: true, data: { saved: 1, stale: 1, failed: 0, refused: 0, savedIds: [U1], staleIds: [U3] } })
    db.rpcCalls = []
    expect(await saveHeldStores([{ uirId: U3, expected: null, storeId: S1 }])).toEqual({ error: STALE })
    expect(pickCalls()).toHaveLength(0)
  })

  it('a failed RPC is reported as failed, not as stale, so its row stays for a retry', async () => {
    // failure caught: a timed-out save listed as "already moved" and dropped from the Held list while the report is still held with no store
    db.pickAnswers[U2] = 'unexpected-answer'   // savePicksCore treats an unknown answer like an RPC error
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const r = await saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }, { uirId: U2, expected: null, storeId: S1 }])
    spy.mockRestore()
    expect(r).toEqual({ ok: true, data: { saved: 1, stale: 0, failed: 1, refused: 0, savedIds: [U1], staleIds: [] } })
  })

  it('more than 200 items, none, or a malformed item is { error } with no RPC', async () => {
    const many = Array.from({ length: 201 }, () => ({ uirId: U1, expected: null, storeId: S1 }))
    expect(await saveHeldStores(many)).toEqual({ error: expect.stringMatching(/200/) })
    expect(await saveHeldStores([])).toEqual({ error: expect.any(String) })
    // failure caught: a garbage id reaching PostgREST / the RPC as a 22P02
    expect(await saveHeldStores([{ uirId: 'nope', expected: null, storeId: S1 }])).toEqual({ error: expect.any(String) })
    expect(await saveHeldStores([{ uirId: U1, expected: 'nope', storeId: S1 }])).toEqual({ error: expect.any(String) })
    expect(await saveHeldStores([{ uirId: U1, expected: null, storeId: null as unknown as string }])).toEqual({ error: expect.any(String) })
    expect(pickCalls()).toHaveLength(0)
  })

  it('saves each item with its expected value as the actor, audits and revalidates', async () => {
    const r = await saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }, { uirId: U2, expected: S2, storeId: S1 }])
    expect(r).toEqual({ ok: true, data: { saved: 2, stale: 0, failed: 0, refused: 0, savedIds: [U1, U2], staleIds: [] } })
    expect(pickCalls().map((c) => c.args)).toEqual([
      { p_uir_id: U1, p_expected: null, p_store_id: S1, p_actor: 'admin-1' },
      { p_uir_id: U2, p_expected: S2, p_store_id: S1, p_actor: 'admin-1' },
    ])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_send.pick_store', metadata: { count: 2, stale: 0 } }))
    expect(revalidatePath).toHaveBeenCalled()
  })

  it('a stale item is counted and the rest are saved', async () => {
    // failure caught: one report changed by someone else failing the whole batch (or being overwritten)
    db.pickAnswers[U2] = 'stale'
    const r = await saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }, { uirId: U2, expected: null, storeId: S1 }])
    expect(r).toEqual({ ok: true, data: { saved: 1, stale: 1, failed: 0, refused: 0, savedIds: [U1], staleIds: [U2] } })
  })

  it('a locked (sent) report is refused, stays in the list, and is never re-sent', async () => {
    // failure caught: a pick on a sent report re-sending it to another store
    db.pickAnswers[U1] = 'locked'
    db.pickAnswers[U2] = 'not_on_list'
    const r = await saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }, { uirId: U2, expected: null, storeId: S2 }])
    expect(r).toEqual({ error: expect.stringMatching(/sent|list/i) })
    expect(db.uirs.get(U1)!.mcdo_store_id).toBeUndefined()
    expect(db.sends.get(U1)!.state).toBe('held')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('an RPC error is the fixed retry text and logs only the code', async () => {
    db.pickRpcError = { code: '57014' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }])).toEqual({ error: FAILED })
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/Forbidden|message/)
    spy.mockRestore()
  })

  it('an SA may save inside their scope', async () => {
    requireSaOrAdmin.mockResolvedValue(SA)
    const r = await saveHeldStores([{ uirId: U1, expected: null, storeId: S1 }])
    expect(r).toMatchObject({ ok: true, data: { saved: 1 } })
    expect(pickCalls()[0].args).toMatchObject({ p_actor: 'sa-1' })
  })
})

describe('setUirMcdoStore', () => {
  beforeEach(() => seed(U1, 'held', { hold_reasons: ['no_roving_pick'] }))

  it('calls mcdo_set_uir_store once with p_expected and the actor, audits', async () => {
    expect(await setUirMcdoStore(U1, S2, S1)).toEqual({ ok: true, data: { uirId: U1 } })
    expect(pickCalls().map((c) => c.args)).toEqual([{ p_uir_id: U1, p_expected: S2, p_store_id: S1, p_actor: 'admin-1' }])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_send.pick_store', resourceId: U1 }))
  })

  it('a null store clears the pick', async () => {
    expect(await setUirMcdoStore(U1, S1, null)).toEqual({ ok: true, data: { uirId: U1 } })
    expect(pickCalls()[0].args).toMatchObject({ p_expected: S1, p_store_id: null })
  })

  it('a covering (coverage-only) SA is refused: own row scope, not read scope', async () => {
    // failure caught: a covering SA (read-only on the report) re-pointing it
    seed(U2, 'held', {}, { store_id: 'store-1', detachment_id: 'det-covered' })
    requireSaOrAdmin.mockResolvedValue(SA)
    await expect(setUirMcdoStore(U2, null, S1)).rejects.toThrow(/forbidden/i)
    expect(pickCalls()).toHaveLength(0)
  })

  it('an admin whose classification is read-only is denied with a throw', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(setUirMcdoStore(U1, null, S1)).rejects.toThrow(/read-only/i)
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('maps the refusals to plain copy and writes no audit', async () => {
    db.pickAnswers[U1] = 'not_on_list'
    expect(await setUirMcdoStore(U1, null, S1)).toEqual({ error: 'That store is not on this post’s list.' })
    db.pickAnswers[U1] = 'locked'
    expect(await setUirMcdoStore(U1, null, S1)).toEqual({ error: 'Already sent to McDo: the store can’t be changed here.' })
    db.pickAnswers[U1] = 'stale'
    expect(await setUirMcdoStore(U1, null, S1)).toEqual({ error: STALE })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('a malformed id is { error } with no RPC', async () => {
    expect(await setUirMcdoStore('nope', null, S1)).toEqual({ error: expect.any(String) })
    expect(await setUirMcdoStore(U1, null, 'nope')).toEqual({ error: expect.any(String) })
    expect(pickCalls()).toHaveLength(0)
  })
})

describe('resolveUncertain', () => {
  it('sent: row becomes sent and a manual receipt lands in mcdo_receipts', async () => {
    seed('u1', 'uncertain')
    const r = await resolveUncertain('u1', { kind: 'sent', responseId: '4821' })
    expect(r).toEqual({ ok: true, data: { uirId: 'u1' } })
    expect(db.sends.get('u1')).toMatchObject({ state: 'sent', response_id: '4821' })
    expect(db.receipts).toEqual([{ response_id: '4821', uir_id: 'u1', source: 'manual' }])
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['mcdo_resolve_uncertain_sent'])
    expect(db.rpcCalls[0].args).toEqual({ p_uir: 'u1', p_expected_input_rev: 3, p_response_id: '4821', p_actor: 'admin-1', p_source: 'admin' })
    expect(db.directWrites).toEqual([])
  })

  it('sent: a response id already recorded for another report is refused and nothing changes', async () => {
    seed('u1', 'uncertain')
    db.receipts.push({ response_id: '4821', uir_id: 'other', source: 'sent' })
    expect(await resolveUncertain('u1', { kind: 'sent', responseId: '4821' })).toEqual({ error: expect.stringContaining('already recorded') })
    expect(db.sends.get('u1')!.state).toBe('uncertain')
    expect(db.receipts).toHaveLength(1)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('sent: an RPC failure is a generic error and writes no audit event', async () => {
    seed('u1', 'uncertain')
    db.rpcError = { code: 'XX000' }
    expect(await resolveUncertain('u1', { kind: 'sent', responseId: '4821' })).toEqual({ error: FAILED })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('sent needs a numeric response id', async () => {
    seed('u1', 'uncertain')
    expect(await resolveUncertain('u1', { kind: 'sent', responseId: ' abc ' })).toEqual({ error: expect.any(String) })
    expect(db.rpcCalls).toHaveLength(0)
    expect(db.receipts).toHaveLength(0)
  })

  it('not_sent: row goes back to received, no receipt', async () => {
    seed('u1', 'uncertain')
    expect(await resolveUncertain('u1', { kind: 'not_sent', attemptId: null })).toEqual({ ok: true, data: { uirId: 'u1' } })
    expect(db.sends.get('u1')!.state).toBe('received')
    expect(db.receipts).toHaveLength(0)
  })

  // R2-F1: the row button on a stale page must not requeue a report whose newer attempt nobody checked.
  it('not_sent with the attempt the admin saw: a newer attempt makes it { error } and the row stays uncertain', async () => {
    seed('u1', 'uncertain')
    db.attempts = [
      { id: 'att-b', uir_id: 'u1', target: 'mcdo', started_at: '2026-11-02T01:00:00Z' },
      { id: 'att-a', uir_id: 'u1', target: 'mcdo', started_at: '2026-11-01T01:00:00Z' },
    ]
    expect(await resolveUncertain('u1', { kind: 'not_sent', attemptId: 'att-a' })).toEqual({ error: STALE })
    expect(db.sends.get('u1')!.state).toBe('uncertain')
    expect(await resolveUncertain('u1', { kind: 'not_sent', attemptId: 'att-b' })).toEqual({ ok: true, data: { uirId: 'u1' } })
    expect(db.sends.get('u1')!.state).toBe('received')
  })

  // R3-B1: "the admin saw no attempt" (attemptId: null) is a check, not an omission: an attempt that landed since makes it stale.
  it('not_sent with attemptId null (no attempt seen) but an attempt exists now: { error } and the row stays uncertain; an omitted attemptId is refused (R1-B3), never a skipped check', async () => {
    seed('u1', 'uncertain')
    db.attempts = [{ id: 'att-a', uir_id: 'u1', target: 'mcdo', started_at: '2026-11-01T01:00:00Z' }]
    expect(await resolveUncertain('u1', { kind: 'not_sent', attemptId: null })).toEqual({ error: STALE })
    expect(db.sends.get('u1')!.state).toBe('uncertain')
    // #2784 R1-B3: omitting it must not bypass the attempt check and requeue past the attempt nobody looked at
    expect(await resolveUncertain('u1', { kind: 'not_sent' } as never)).toEqual({ error: FAILED })
    expect(db.sends.get('u1')!.state).toBe('uncertain')
  })

  // R2-B2: the attempt compare must happen at the write (one RPC), not in an earlier read the admin's answer can outlive.
  it('not_sent: a newer attempt that lands after the app loaded the row but before the write still makes it { error } and the row stays uncertain', async () => {
    seed('u1', 'uncertain')
    db.attempts = [{ id: 'att-a', uir_id: 'u1', target: 'mcdo', started_at: '2026-11-01T01:00:00Z' }]
    db.beforeTransition = () => { db.attempts.unshift({ id: 'att-b', uir_id: 'u1', target: 'mcdo', started_at: '2026-11-02T01:00:00Z' }) }
    expect(await resolveUncertain('u1', { kind: 'not_sent', attemptId: 'att-a' })).toEqual({ error: STALE })
    expect(db.sends.get('u1')!.state).toBe('uncertain')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('only uncertain rows resolve; a row that moved on is { error } with no receipt', async () => {
    seed('u1', 'sent')
    expect(await resolveUncertain('u1', { kind: 'sent', responseId: '9' })).toEqual({ error: expect.any(String) })
    seed('u2', 'uncertain')
    db.beforeTransition = () => { db.sends.get('u2')!.state = 'sent' }
    expect(await resolveUncertain('u2', { kind: 'sent', responseId: '10' })).toEqual({ error: STALE })
    expect(db.receipts).toHaveLength(0)
  })
})

describe('clearDuplicate', () => {
  it('moves skipped_duplicate to received, records who and why, removes a duplicate-source receipt', async () => {
    seed('u1', 'skipped_duplicate', { duplicate_response_id: '77' })
    db.receipts.push({ response_id: '77', uir_id: 'u1', source: 'duplicate' })
    const r = await clearDuplicate('u1', '  matched the wrong report  ')
    expect(r).toEqual({ ok: true, data: { uirId: 'u1' } })
    expect(db.sends.get('u1')).toMatchObject({ state: 'received', duplicate_cleared_by: 'admin-1', duplicate_response_id: null })
    expect(db.receipts).toHaveLength(0)
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['mcdo_clear_duplicate'])
    expect(db.rpcCalls[0].args).toEqual({ p_uir: 'u1', p_expected_input_rev: 3, p_actor: 'admin-1', p_reason: 'matched the wrong report', p_source: 'admin' })
    expect(db.directWrites).toEqual([])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_send.clear_duplicate', metadata: expect.objectContaining({ reason: 'matched the wrong report' }) }))
  })

  it('keeps a receipt whose source is not duplicate', async () => {
    seed('u1', 'skipped_duplicate')
    db.receipts.push({ response_id: '77', uir_id: 'u1', source: 'import_resolved' })
    expect(await clearDuplicate('u1', 'because')).toEqual({ error: expect.any(String) })
    expect(db.receipts).toHaveLength(1)
    expect(db.sends.get('u1')!.state).toBe('skipped_duplicate')
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(db.directWrites).toEqual([])
  })

  it('a reason is required; a non-duplicate row is { error }', async () => {
    seed('u1', 'skipped_duplicate')
    expect(await clearDuplicate('u1', '   ')).toEqual({ error: expect.any(String) })
    seed('u2', 'sent')
    expect(await clearDuplicate('u2', 'because')).toEqual({ error: expect.any(String) })
    expect(db.rpcCalls).toHaveLength(0)
  })
})

describe('sendWithoutTidy', () => {
  it('held ai_failed only -> queued with ai_tidy no_fixes and an audited reason', async () => {
    seed('u1', 'held', { hold_reasons: ['ai_failed'], ai_failures: 2 })
    const r = await sendWithoutTidy('u1', 'model refuses this narrative')
    expect(r).toEqual({ ok: true, data: { uirId: 'u1' } })
    expect(db.sends.get('u1')).toMatchObject({ state: 'queued', ai_tidy: 'no_fixes', hold_reasons: [], prepared_input_rev: 3 })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_send.send_without_tidy', metadata: expect.objectContaining({ reason: 'model refuses this narrative' }) }))
  })

  it('refuses a row held for anything else, or for more than ai_failed; a reason is required', async () => {
    seed('u1', 'held', { hold_reasons: ['ai_failed', 'no_store_link'] })
    expect(await sendWithoutTidy('u1', 'x')).toEqual({ error: expect.any(String) })
    seed('u2', 'held', { hold_reasons: ['too_long'] })
    expect(await sendWithoutTidy('u2', 'x')).toEqual({ error: expect.any(String) })
    seed('u3', 'held', { hold_reasons: ['ai_failed'] })
    expect(await sendWithoutTidy('u3', '  ')).toEqual({ error: expect.any(String) })
    expect(db.rpcCalls).toHaveLength(0)
  })
})

describe('loadMcdoPanel', () => {
  it('an SA outside scope is denied with a throw', async () => {
    seed('u1', 'sent', {}, { store_id: 'store-9', detachment_id: 'det-9' })
    requireSaOrAdmin.mockResolvedValue(SA)
    await expect(loadMcdoPanel('u1')).rejects.toThrow(/forbidden/i)
  })

  it('labels each sent answer with its question title (the stored payload is keyed by title)', async () => {
    seed('u1', 'sent', { sent_attempt_id: 'att-1', response_id: '77' })
    db.attempts.push({
      id: 'att-1', uir_id: 'u1', target: 'mcdo', phase: 'replied', outcome: 'sent', http_status: 201, started_at: '2026-11-12T01:00:00Z',
      response_id: '77', payload: { 'Date Reported': '2026-11-12', 'Incident Type': 'Robbery' },
    })
    const r = await loadMcdoPanel('u1')
    expect(r).toMatchObject({ ok: true })
    expect((r as any).data.sentPayload).toEqual([
      { question: 'Date Reported', answer: '2026-11-12' },
      { question: 'Incident Type', answer: 'Robbery' },
    ])
  })

  it('returns null for a UIR with no send row', async () => {
    db.uirs.set('u1', { id: 'u1', store_id: 'store-1', detachment_id: null })
    expect(await loadMcdoPanel('u1')).toEqual({ ok: true, data: null })
  })
})

describe('bulkAttentionAction', () => {
  const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

  it('one row that moved on is counted stale and the others still run: { done, stale, failed } (a bulk retry must not stop or lie)', async () => {
    seed(U(1), 'failed')
    seed(U(2), 'sent')       // someone resolved it while the admin ticked rows
    seed(U(3), 'failed')
    const r = await bulkAttentionAction({ kind: 'failed', uirIds: [U(1), U(2), U(3), U(1)] })   // a duplicate id runs once
    expect(r).toEqual({ ok: true, data: { done: 2, stale: 1, failed: 0 } })
    expect([U(1), U(2), U(3)].map((id) => db.sends.get(id)!.state)).toEqual(['received', 'sent', 'received'])
    // every row went through the per-row path: one audit event each
    expect(logAuditEvent).toHaveBeenCalledTimes(2)
  })

  // R1-S1: a 100-row batch must not spend 100 hits of the shared rate-limit bucket, and must not repeat the page revalidations per row.
  it('gates and rate-limits once for the whole batch and revalidates the admin views once, after the loop', async () => {
    for (const n of [1, 2, 3]) seed(U(n), 'failed')
    vi.mocked(gate).mockClear()
    await bulkAttentionAction({ kind: 'failed', uirIds: [U(1), U(2), U(3)] })
    expect(gate).toHaveBeenCalledTimes(1)
    expect(requireSectionEdit.mock.calls.map((c) => c[0])).toEqual(['reports-sa', 'reports-admin'])   // one check of each gate, not one per row
    expect(revalidatePath.mock.calls.filter((c) => c[0] === '/dashboard/admin/mcdo-uir-stats')).toHaveLength(1)
  })

  // R1-F2: nothing done is not a green success; the views still repaint so the dead rows leave the list.
  it('every row stale: answers { error } (the client keeps the ticks) and still revalidates once', async () => {
    seed(U(1), 'sent')
    seed(U(2), 'sent')
    expect(await bulkAttentionAction({ kind: 'failed', uirIds: [U(1), U(2)] })).toEqual({ error: STALE })
    expect(revalidatePath.mock.calls.filter((c) => c[0] === '/dashboard/admin/mcdo-uir-stats')).toHaveLength(1)
  })

  // R1-B2: the admin confirmed "not in the form" for the attempt they saw; a newer attempt may already be in McDo's form.
  it('uncertain: a report whose latest real attempt is not the one the admin saw is counted stale and not requeued', async () => {
    seed(U(1), 'uncertain')
    seed(U(2), 'uncertain')
    db.attempts = [
      { id: 'att-1a', uir_id: U(1), target: 'mcdo', started_at: '2026-11-01T01:00:00Z' },
      { id: 'att-1b', uir_id: U(1), target: 'mcdo', started_at: '2026-11-02T01:00:00Z' },   // sent again after the admin loaded the list
      { id: 'att-2a', uir_id: U(2), target: 'mcdo', started_at: '2026-11-01T01:00:00Z' },
    ]
    // the fake ignores order(), so give it the newest first like the real query returns
    db.attempts.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
    const r = await bulkAttentionAction({ kind: 'uncertain', uirIds: [U(1), U(2)], attemptIds: { [U(1)]: 'att-1a', [U(2)]: 'att-2a' } })
    expect(r).toEqual({ ok: true, data: { done: 1, stale: 1, failed: 0 } })
    expect(db.sends.get(U(1))!.state).toBe('uncertain')
    expect(db.sends.get(U(2))!.state).toBe('received')
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
  })

  it('bulk uncertain: a null attempt id (none seen) for a report that has an attempt now is stale, not requeued', async () => {
    seed(U(1), 'uncertain')
    db.attempts = [{ id: 'att-1a', uir_id: U(1), target: 'mcdo', started_at: '2026-11-01T01:00:00Z' }]
    expect(await bulkAttentionAction({ kind: 'uncertain', uirIds: [U(1)], attemptIds: { [U(1)]: null } })).toEqual({ error: STALE })
    expect(db.sends.get(U(1))!.state).toBe('uncertain')
  })

  it('uncertain without the attempt ids is refused before any write', async () => {
    seed(U(1), 'uncertain')
    expect(await bulkAttentionAction({ kind: 'uncertain', uirIds: [U(1)] })).toEqual({ error: expect.any(String) })
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('a row-level error that is not "changed" is counted failed, not stale', async () => {
    seed(U(1), 'failed')
    db.transitionError = { code: 'XX000' }
    expect(await bulkAttentionAction({ kind: 'failed', uirIds: [U(1)] })).toEqual({ error: FAILED })
  })

  it.each([
    ['uncertain', 'uncertain', undefined, { state: 'received' }],
    ['duplicates', 'skipped_duplicate', '  not a real duplicate ', { state: 'received' }],
    ['ai-failed', 'held', 'text is fine', { state: 'queued', ai_tidy: 'no_fixes' }],
  ] as const)('%s: runs the matching row action (uncertain = "not in the form", the others carry the one shared reason)', async (kind, from, reason, want) => {
    seed(U(1), from, from === 'held' ? { hold_reasons: ['ai_failed'] } : {})
    seed(U(2), from, from === 'held' ? { hold_reasons: ['ai_failed'] } : {})
    db.attempts = [{ id: 'a1', uir_id: U(1), target: 'mcdo', started_at: '2026-11-01T01:00:00Z' }]
    const r = await bulkAttentionAction({ kind, uirIds: [U(1), U(2)], reason, attemptIds: { [U(1)]: 'a1', [U(2)]: null } })
    expect(r).toEqual({ ok: true, data: { done: 2, stale: 0, failed: 0 } })
    expect(db.sends.get(U(2))).toMatchObject(want)
    if (reason) expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ reason: reason.trim() }) }))
    expect(db.receipts).toHaveLength(0)   // "not sent" never writes a manual receipt
  })

  it('rejects bad input before any write: no ids, a non-uuid, over 100, a reason-less duplicates/ai-failed call, an unknown kind', async () => {
    seed(U(1), 'skipped_duplicate')
    expect(await bulkAttentionAction({ kind: 'failed', uirIds: [] })).toEqual({ error: expect.any(String) })
    expect(await bulkAttentionAction({ kind: 'failed', uirIds: ['u1'] })).toEqual({ error: expect.any(String) })
    expect(await bulkAttentionAction({ kind: 'failed', uirIds: [U(1), 'x'] })).toEqual({ error: expect.any(String) })
    expect(await bulkAttentionAction({ kind: 'failed', uirIds: Array.from({ length: 101 }, (_, i) => U(i + 1)) })).toEqual({ error: expect.any(String) })
    expect(await bulkAttentionAction({ kind: 'duplicates', uirIds: [U(1)], reason: '   ' })).toEqual({ error: expect.any(String) })
    expect(await bulkAttentionAction({ kind: 'ai-failed', uirIds: [U(1)] })).toEqual({ error: expect.any(String) })
    expect(await bulkAttentionAction({ kind: 'repeats' as never, uirIds: [U(1)] })).toEqual({ error: expect.any(String) })
    expect(db.rpcCalls).toHaveLength(0)
    expect(db.sends.get(U(1))!.state).toBe('skipped_duplicate')
  })

  it('accepts exactly 100 ids (the biggest page)', async () => {
    for (let i = 1; i <= 100; i += 1) seed(U(i), 'failed')
    const r = await bulkAttentionAction({ kind: 'failed', uirIds: Array.from({ length: 100 }, (_, i) => U(i + 1)) })
    expect(r).toEqual({ ok: true, data: { done: 100, stale: 0, failed: 0 } })
  })

  it('an SA, even in scope, is denied with a throw and nothing is written; so is an admin read-only on the Stats page (reports-admin)', async () => {
    seed(U(1), 'failed')
    requireSaOrAdmin.mockResolvedValue(SA)
    await expect(bulkAttentionAction({ kind: 'failed', uirIds: [U(1)] })).rejects.toThrow(/forbidden/i)
    requireSaOrAdmin.mockResolvedValue(ADMIN)
    requireSectionEdit.mockImplementation(async (key: string) => (key === 'reports-admin' ? { ok: false, error: 'Read-only access for your classification' } : { ok: true, access: { isAdmin: true } }))
    await expect(bulkAttentionAction({ kind: 'failed', uirIds: [U(1)] })).rejects.toThrow(/read-only/i)
    expect(db.rpcCalls).toHaveLength(0)
    expect(db.sends.get(U(1))!.state).toBe('failed')
  })

  // SEC: the bulk bar needs BOTH edit gates; an admin denied the single-row write (reports-sa) must not get it in bulk.
  it('an admin who can edit reports-admin but not reports-sa is denied with a throw, nothing written', async () => {
    seed(U(1), 'failed')
    requireSectionEdit.mockImplementation(async (key: string) => (key === 'reports-admin' ? { ok: true, access: { isAdmin: true } } : { ok: false, error: 'Read-only access for your classification' }))
    await expect(bulkAttentionAction({ kind: 'failed', uirIds: [U(1)] })).rejects.toThrow(/read-only/i)
    expect(db.sends.get(U(1))!.state).toBe('failed')
  })

  it('an admin who can edit both reports-sa and reports-admin is allowed', async () => {
    seed(U(1), 'failed')
    expect(await bulkAttentionAction({ kind: 'failed', uirIds: [U(1)] })).toEqual({ ok: true, data: { done: 1, stale: 0, failed: 0 } })
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-sa')
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-admin')
  })
})
