import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import raw from '@/lib/mcdo-form/__tests__/fixtures/form-def.synthetic.json'
import { definitionFingerprint } from '@/lib/mcdo-form/definition'
import type { FormDefinition } from '@/lib/mcdo-form/types'

// Admin "McDo UIR Stats" actions (plan Task 13). A small in-memory Supabase stands in for the service-role client and records every
// write and RPC, so each refusal can assert that NOTHING was written; the Forms client, the classifier and the AI pre-send are
// mocked (no network, no model call). Synthetic data only.

const DEF = raw as unknown as FormDefinition
const FINGERPRINT = definitionFingerprint(DEF)
const MCDO_ID = 'MCDOFORMID123'
const TEST_URL = 'https://forms.office.com/Pages/ResponsePage.aspx?id=TESTFORMID456'
const UIR_A = '11111111-1111-4111-8111-111111111111'
const UIR_B = '22222222-2222-4222-8222-222222222222'

type Row = Record<string, any>

const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  writes: [] as Array<{ table: string; op: 'insert' | 'update'; values: any; match: Row[] }>,
  rpcs: [] as Array<{ fn: string; args: any }>,
  rpcResult: {} as Record<string, (args: any) => any>,
  rpcError: {} as Record<string, { code: string }>,
  /** Per-call errors, consumed one per call (null = that call succeeds); once empty the call succeeds. */
  rpcErrorSeq: {} as Record<string, Array<{ code: string } | null>>,
}))

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  mcdoCfg: vi.fn(),
  fetchDef: vi.fn(),
  submit: vi.fn(),
  classify: vi.fn(),
  presend: vi.fn(),
  notice: vi.fn(),
  chainMembers: vi.fn(),
  facts: { current: new Map<string, any>() },
  mappings: { current: [] as any[] },
}))

function builder(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  let op: 'select' | 'insert' | 'update' = 'select'
  let values: any
  let limitN: number | undefined
  let head = false
  const rows = () => (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
  const run = () => {
    if (op === 'insert') {
      const list = Array.isArray(values) ? values : [values]
      db.writes.push({ table, op, values, match: [] })
      ;(db.tables[table] ??= []).push(...list.map((v: Row) => ({ ...v })))
      return { data: list, error: null }
    }
    if (op === 'update') {
      const match = rows()
      db.writes.push({ table, op, values, match })
      for (const r of match) Object.assign(r, values)
      return { data: match, error: null }
    }
    const found = rows().slice(0, limitN)
    return head ? { data: null, error: null, count: rows().length } : { data: found, error: null, count: found.length }
  }
  const q: any = {
    select: (_c?: string, opts?: { head?: boolean }) => {
      if (opts?.head) head = true
      return q
    },
    insert: (v: any) => ((op = 'insert'), (values = v), q),
    update: (v: any) => ((op = 'update'), (values = v), q),
    eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
    neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
    in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q),
    is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
    lt: (c: string, v: any) => (filters.push((r) => r[c] < v), q),
    like: (c: string, p: string) => (filters.push((r) => String(r[c] ?? '').endsWith(p.replace(/^%/, ''))), q),
    contains: (c: string, v: unknown[]) => (filters.push((r) => v.every((x) => (r[c] ?? []).includes(x))), q),
    order: () => q,
    limit: (n: number) => ((limitN = n), q),
    range: () => q,
    maybeSingle: async () => {
      const res = run()
      return { data: (res.data as Row[] | null)?.[0] ?? null, error: null }
    },
    single: async () => {
      const res = run()
      return { data: (res.data as Row[] | null)?.[0] ?? null, error: null }
    },
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  }
  return q
}

vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: (t: string) => builder(t),
    rpc: async (fn: string, args: any) => {
      db.rpcs.push({ fn, args })
      const seq = db.rpcErrorSeq[fn]
      if (seq?.length) {
        const e = seq.shift()
        if (e) return { data: null, error: e }
      } else if (db.rpcError[fn]) return { data: null, error: db.rpcError[fn] }
      const handler = db.rpcResult[fn]
      return { data: handler ? handler(args) : true, error: null }
    },
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.gate, requireSectionEdit: mocks.gate }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: mocks.audit, AUDIT_ACTIONS: {} }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }) }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))
vi.mock('@/lib/mcdo-form/events', () => ({ raiseMcdoNotice: mocks.notice, recordSendEvent: vi.fn() }))
vi.mock('@/lib/mcdo-form/forms-client', () => ({ fetchFormDefinition: mocks.fetchDef, submitResponse: mocks.submit }))
vi.mock('@/lib/mcdo-form/targets', async (orig) => ({ ...(await orig<typeof import('@/lib/mcdo-form/targets')>()), mcdoTargetConfig: mocks.mcdoCfg }))
vi.mock('@/lib/mcdo-form/classify', async (orig) => ({ ...(await orig<typeof import('@/lib/mcdo-form/classify')>()), classifyReceived: mocks.classify }))
vi.mock('@/lib/mcdo-form/ai-presend', () => ({ runAiPresend: mocks.presend }))
vi.mock('@/lib/mcdo-form/load', () => ({
  createLoader: () => ({
    uirFacts: async (ids: string[]) => new Map(ids.filter((i) => mocks.facts.current.has(i)).map((i) => [i, mocks.facts.current.get(i)])),
    mappings: async () => mocks.mappings.current,
    chainMembers: mocks.chainMembers,
  }),
}))

import {
  approveFormDefinition,
  confirmImport,
  continueBacklog,
  refreshFormDefinition,
  resumeAfterAiPause,
  resumeSending,
  saveFormTarget,
  saveTypeMapping,
  setBacklogPaused,
  testSend,
  updateMcdoPace,
  updateMcdoSwitches,
} from '../actions'

const settings = (over: Row = {}): Row => ({
  id: true,
  mcdo_client_id: 'client-1',
  new_enabled: false,
  new_enabled_at: null,
  backlog_enabled: false,
  backlog_started_on: null,
  backlog_paused: false,
  backlog_continue_at: null,
  import_confirmed_at: null,
  ai_paused_at: null,
  ai_paused_reason: null,
  send_paused_at: null,
  send_paused_reason: null,
  backoff_until: null,
  consecutive_failures: 0,
  consecutive_uncertain: 0,
  consecutive_presend: 0,
  ...over,
})

function seed(over: { settings?: Row; mcdo?: Row; test?: Row } = {}) {
  db.tables = {
    mcdo_form_settings: [settings(over.settings)],
    mcdo_form_targets: [
      { target: 'mcdo', form_id: MCDO_ID, form_url: null, definition: DEF, definition_hash: FINGERPRINT, approved_hash: FINGERPRINT, ...over.mcdo },
      { target: 'test', form_id: 'TESTFORMID456', form_url: TEST_URL, definition: DEF, definition_hash: FINGERPRINT, approved_hash: FINGERPRINT, ...over.test },
    ],
    mcdo_type_mappings: [{ id: 7, our_colour: 'red', our_type: 'Defective Equipment', mcdo_type: 'Defective CCTV System', ongoing: false, send_case_closed: false, active: true }],
    uir_mcdo_sends: [],
    mcdo_form_imports: [],
  }
}

const PACE = { rampDay1: 50, rampDays2to4: 200, rampAfter: 600, windowStart: '07:00', windowEnd: '21:00', newCapRun: 20, newCapDay: 400 }

const written = (table: string) => db.writes.filter((w) => w.table === table)
const SEND_TABLE_RPCS = ['mcdo_transition', 'mcdo_send_claim', 'mcdo_send_begin_attempt', 'mcdo_send_finish_attempt', 'invalidate_mcdo_sends']

beforeEach(() => {
  vi.clearAllMocks()
  db.writes = []
  db.rpcs = []
  db.rpcResult = {}
  db.rpcError = {}
  db.rpcErrorSeq = {}
  seed()
  mocks.gate.mockResolvedValue({ ok: true, access: { userId: 'admin-1', isAdmin: true } })
  mocks.mcdoCfg.mockReturnValue({ target: 'mcdo', formId: MCDO_ID, formUrl: `https://forms.office.com/Pages/ResponsePage.aspx?id=${MCDO_ID}` })
  mocks.fetchDef.mockResolvedValue({ ok: true, def: DEF })
  mocks.submit.mockResolvedValue({ kind: 'sent', responseId: '9001' })
  mocks.classify.mockResolvedValue({ considered: 0 })
  mocks.presend.mockResolvedValue({ considered: 0, calls: 0, applied: 0, paused: null, stoppedBy: null })
  mocks.chainMembers.mockResolvedValue([])
  mocks.facts.current = new Map([
    [
      UIR_A,
      {
        uirId: UIR_A,
        clientId: 'client-1',
        riskCategory: 'red',
        incidentType: 'Defective Equipment',
        incidentDateIso: '2026-11-03T12:15:00Z',
        whenText: 'sa likod',
        filedAtIso: '2026-11-03T15:30:00Z',
        texts: { who: 'Two men', what: 'CCTV was down', where: 'Back door', why: 'Unknown', how: 'Power loss' },
        guardFullName: 'Juan Dela Cruz',
        store: { region: 'NORTH', pc: 'ALPHA', storeCode: '123', storeName: 'Synthetic Store', rgmName: 'Pat Sample', closedAtIso: null },
        franchise: false,
        roving: null,
      },
    ],
  ])
  mocks.mappings.current = [{ ourColour: 'red', ourType: 'Defective Equipment', mcdoType: 'Defective CCTV System', ongoing: false, caseClosed: false, active: true }]
  db.tables.uir_mcdo_sends = [
    { uir_id: UIR_A, lane: 'backlog', state: 'queued', input_rev: 2, chain_group: null, status_source: null, mcdo_status: null, override_mcdo_type: null, is_update: false },
  ]
})

describe('every write is gated', () => {
  const calls: Array<[string, () => Promise<unknown>]> = [
    ['updateMcdoSwitches', () => updateMcdoSwitches({ newEnabled: true })],
    ['updateMcdoPace', () => updateMcdoPace(PACE)],
    ['setBacklogPaused', () => setBacklogPaused(true)],
    ['continueBacklog', () => continueBacklog()],
    ['resumeAfterAiPause', () => resumeAfterAiPause()],
    ['resumeSending', () => resumeSending()],
    ['refreshFormDefinition', () => refreshFormDefinition('test')],
    ['approveFormDefinition', () => approveFormDefinition('test', FINGERPRINT)],
    ['saveTypeMapping', () => saveTypeMapping({ ourColour: 'red', ourType: 'Defective Equipment', mcdoType: 'Defective CCTV System', ongoing: false, caseClosed: false, active: true })],
    ['saveFormTarget', () => saveFormTarget({ target: 'test', formUrl: TEST_URL })],
    ['testSend', () => testSend({ uirIds: [UIR_A] })],
    ['confirmImport', () => confirmImport()],
  ]

  it.each(calls)('%s throws for a caller who is not an admin with edit rights, and touches nothing', async (_name, call) => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Only admins can manage McDo UIR Stats' })
    await expect(call()).rejects.toThrow('Only admins can manage McDo UIR Stats')
    expect(db.writes).toHaveLength(0)
    expect(db.rpcs).toHaveLength(0)
    expect(mocks.fetchDef).not.toHaveBeenCalled()
    expect(mocks.submit).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('a read-only classification is refused the same way', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(updateMcdoPace(PACE)).rejects.toThrow('Read-only access')
    expect(written('mcdo_form_settings')).toHaveLength(0)
  })
})

describe('updateMcdoSwitches', () => {
  it('refuses to switch on in a preview (no live McDo target) and writes nothing', async () => {
    mocks.mcdoCfg.mockReturnValue(null)
    const res = await updateMcdoSwitches({ newEnabled: true })
    expect(res).toMatchObject({ error: expect.stringMatching(/live app|Production/i) })
    expect(db.writes).toHaveLength(0)
  })

  it('refuses without an approved McDo form definition', async () => {
    seed({ mcdo: { approved_hash: null } })
    const res = await updateMcdoSwitches({ newEnabled: true })
    expect(res).toMatchObject({ error: expect.stringMatching(/approve/i) })
    expect(db.writes).toHaveLength(0)
  })

  it('refuses while the form has changed since it was approved', async () => {
    seed({ mcdo: { approved_hash: 'older-hash' } })
    const res = await updateMcdoSwitches({ newEnabled: true })
    expect(res).toMatchObject({ error: expect.stringMatching(/changed/i) })
    expect(db.writes).toHaveLength(0)
  })

  it('refuses the backlog without a confirmed import and names the step', async () => {
    const res = await updateMcdoSwitches({ backlogEnabled: true })
    expect(res).toMatchObject({ error: expect.stringMatching(/import/i) })
    expect(written('mcdo_form_settings')).toHaveLength(0)
  })

  it('switches the backlog on after the import is confirmed, stamps who/when, and returns the AI-cap reminder', async () => {
    seed({ settings: { import_confirmed_at: '2026-11-12T00:00:00Z' } })
    const res = await updateMcdoSwitches({ backlogEnabled: true })
    expect(res).toMatchObject({ ok: true, data: { backlogEnabled: true, aiCapReminder: true } })
    const w = written('mcdo_form_settings')[0]
    expect(w.values).toMatchObject({ backlog_enabled: true, backlog_enabled_by: 'admin-1', updated_by: 'admin-1' })
    expect(w.values.backlog_started_on).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    expect(mocks.revalidate).toHaveBeenCalledTimes(1)
  })

  it('switching OFF needs no live target and no approved form', async () => {
    seed({ settings: { new_enabled: true, backlog_enabled: true }, mcdo: { approved_hash: null } })
    mocks.mcdoCfg.mockReturnValue(null)
    const res = await updateMcdoSwitches({ newEnabled: false, backlogEnabled: false })
    expect(res).toMatchObject({ ok: true })
    expect(written('mcdo_form_settings')[0].values).toMatchObject({ new_enabled: false, backlog_enabled: false })
  })

  it('turning new on moves unlocked lane=new rows created before it to the backlog, and leaves locked rows alone', async () => {
    seed({ settings: { new_enabled_at: '2026-11-01T00:00:00Z' } })
    db.tables.uir_mcdo_sends = [
      { uir_id: UIR_A, lane: 'new', state: 'queued', created_at: '2026-11-05T00:00:00Z' },
      { uir_id: UIR_B, lane: 'new', state: 'sent', created_at: '2026-11-05T00:00:00Z' },
    ]
    // the transition RPC really re-lanes the row, as the database does
    db.rpcResult.mcdo_transition = (a: any) => {
      const row = db.tables.uir_mcdo_sends.find((r) => r.uir_id === a.p_uir)
      if (row) Object.assign(row, a.p_patch)
      return true
    }
    const res = await updateMcdoSwitches({ newEnabled: true })
    expect(res).toMatchObject({ ok: true, data: { movedToBacklog: 1 } })
    const moves = db.rpcs.filter((r) => r.fn === 'mcdo_transition')
    expect(moves).toHaveLength(1)
    expect(moves[0].args).toMatchObject({ p_uir: UIR_A, p_to: 'queued', p_patch: { lane: 'backlog' }, p_actor: 'admin-1', p_source: 'admin' })
    // the old rows are moved BEFORE the switch goes on: the first write stamps the cut-off with the switch still off
    const writes = written('mcdo_form_settings')
    expect(writes[0].values).toMatchObject({ new_enabled_by: 'admin-1' })
    expect(writes[0].values).not.toHaveProperty('new_enabled')
    expect(writes[0].values).toHaveProperty('new_enabled_at')
    expect(writes[1].values).toMatchObject({ new_enabled: true })
  })

  it('turning new on fails closed (switch stays off) while an old new-lane row is still in flight', async () => {
    seed({ settings: { new_enabled_at: '2026-11-01T00:00:00Z' } })
    db.tables.uir_mcdo_sends = [{ uir_id: UIR_A, lane: 'new', state: 'sending', created_at: '2026-11-05T00:00:00Z' }]
    const res = await updateMcdoSwitches({ newEnabled: true })
    expect(res).toHaveProperty('error')
    expect(written('mcdo_form_settings').some((w) => w.values.new_enabled === true)).toBe(false)
  })

  it('a concurrent switch-on that already enabled the lane is not re-stamped, and nothing is moved', async () => {
    db.tables.uir_mcdo_sends = [{ uir_id: UIR_A, lane: 'new', state: 'queued', created_at: '2026-11-05T00:00:00Z' }]
    // the other request lands between this one's read and its first write
    mocks.mcdoCfg.mockImplementation(() => {
      // swap the row object: the code under test already holds a snapshot of the old one
      db.tables.mcdo_form_settings[0] = { ...db.tables.mcdo_form_settings[0], new_enabled: true, new_enabled_at: '2026-11-06T00:00:00Z' }
      return { target: 'mcdo', formId: MCDO_ID, formUrl: `https://forms.office.com/Pages/ResponsePage.aspx?id=${MCDO_ID}` }
    })
    const res = await updateMcdoSwitches({ newEnabled: true })
    expect(res).toMatchObject({ error: expect.stringMatching(/try again/i) })
    expect(db.tables.mcdo_form_settings[0]).toMatchObject({ new_enabled: true, new_enabled_at: '2026-11-06T00:00:00Z' })
    expect(db.rpcs.filter((r) => r.fn === 'mcdo_transition')).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('a switch-on whose stamp was overwritten by a concurrent request does not enable the lane', async () => {
    db.tables.uir_mcdo_sends = [{ uir_id: UIR_A, lane: 'new', state: 'queued', created_at: '2026-11-05T00:00:00Z' }]
    db.rpcResult.mcdo_transition = (a: any) => {
      Object.assign(db.tables.uir_mcdo_sends.find((r) => r.uir_id === a.p_uir)!, a.p_patch)
      // while the move runs, a second request stamps its own later cut-off
      Object.assign(db.tables.mcdo_form_settings[0], { new_enabled_at: '2099-01-01T00:00:00.000Z' })
      return true
    }
    const res = await updateMcdoSwitches({ newEnabled: true })
    expect(res).toMatchObject({ error: expect.stringMatching(/try again/i) })
    expect(db.tables.mcdo_form_settings[0]).toMatchObject({ new_enabled: false, new_enabled_at: '2099-01-01T00:00:00.000Z' })
    expect(written('mcdo_form_settings').some((w) => w.values.new_enabled === true && w.match.length > 0)).toBe(false)
    expect(mocks.audit).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_form.switches' }))
  })

  it('a blocked switch-on leaves the other switch in the same call untouched', async () => {
    seed({ settings: { import_confirmed_at: '2026-11-12T00:00:00Z' } })
    db.tables.uir_mcdo_sends = [{ uir_id: UIR_A, lane: 'new', state: 'sending', created_at: '2026-11-05T00:00:00Z' }]
    const res = await updateMcdoSwitches({ newEnabled: true, backlogEnabled: true })
    expect(res).toHaveProperty('error')
    expect(db.tables.mcdo_form_settings[0]).toMatchObject({ new_enabled: false, backlog_enabled: false, backlog_started_on: null })
    for (const w of written('mcdo_form_settings')) {
      expect(w.values).not.toHaveProperty('backlog_enabled')
      expect(w.values).not.toHaveProperty('backlog_enabled_by')
      expect(w.values).not.toHaveProperty('backlog_started_on')
    }
  })

  it('a successful combined call enables both switches in the final write', async () => {
    seed({ settings: { import_confirmed_at: '2026-11-12T00:00:00Z' } })
    const res = await updateMcdoSwitches({ newEnabled: true, backlogEnabled: true })
    expect(res).toMatchObject({ ok: true, data: { newEnabled: true, backlogEnabled: true } })
    expect(db.tables.mcdo_form_settings[0]).toMatchObject({ new_enabled: true, backlog_enabled: true, backlog_enabled_by: 'admin-1' })
  })

  it('does not move the stamp when new is already on', async () => {
    seed({ settings: { new_enabled: true, new_enabled_at: '2026-11-01T00:00:00Z' } })
    await updateMcdoSwitches({ newEnabled: true })
    const values = written('mcdo_form_settings')[0]?.values ?? {}
    expect(values).not.toHaveProperty('new_enabled_at')
  })

  it('rejects a call that sets neither switch', async () => {
    expect(await updateMcdoSwitches({})).toHaveProperty('error')
    expect(db.writes).toHaveLength(0)
  })
})

describe('updateMcdoPace', () => {
  it('saves a valid pace and caps', async () => {
    const res = await updateMcdoPace(PACE)
    expect(res).toMatchObject({ ok: true })
    expect(written('mcdo_form_settings')[0].values).toMatchObject({
      ramp_day1: 50, ramp_days2to4: 200, ramp_after: 600, window_start: '07:00', window_end: '21:00', new_cap_run: 20, new_cap_day: 400,
    })
  })

  it.each([
    ['ramp 5 000', { ...PACE, rampAfter: 5000 }],
    ['negative ramp', { ...PACE, rampDay1: -1 }],
    ['fractional ramp', { ...PACE, rampDay1: 1.5 }],
    ['window start after end', { ...PACE, windowStart: '21:00', windowEnd: '07:00' }],
    ['bad time text', { ...PACE, windowStart: '7am' }],
    ['run cap 0', { ...PACE, newCapRun: 0 }],
    ['run cap 51', { ...PACE, newCapRun: 51 }],
    ['day cap 2 001', { ...PACE, newCapDay: 2001 }],
  ])('refuses %s', async (_n, bad) => {
    const res = await updateMcdoPace(bad)
    expect(res).toHaveProperty('error')
    expect(db.writes).toHaveLength(0)
  })
})

describe('pause, continue and resume', () => {
  it('pauses and un-pauses the backlog', async () => {
    expect(await setBacklogPaused(true)).toMatchObject({ ok: true })
    expect(written('mcdo_form_settings')[0].values).toMatchObject({ backlog_paused: true })
  })

  it('continueBacklog stamps backlog_continue_at', async () => {
    expect(await continueBacklog()).toMatchObject({ ok: true })
    expect(written('mcdo_form_settings')[0].values.backlog_continue_at).toBeTruthy()
  })

  it('resumeAfterAiPause clears the AI pause only', async () => {
    seed({ settings: { ai_paused_at: '2026-11-12T01:00:00Z', ai_paused_reason: 'provider_error', send_paused_at: '2026-11-12T01:00:00Z' } })
    await resumeAfterAiPause()
    const v = written('mcdo_form_settings')[0].values
    expect(v).toMatchObject({ ai_paused_at: null, ai_paused_reason: null })
    expect(v).not.toHaveProperty('send_paused_at')
  })

  it('resumeSending clears the send pause, backoff and counters', async () => {
    seed({ settings: { send_paused_at: '2026-11-12T01:00:00Z', send_paused_reason: 'uncertain_streak', backoff_until: '2026-11-12T02:00:00Z', consecutive_uncertain: 2 } })
    expect(await resumeSending()).toMatchObject({ ok: true })
    expect(written('mcdo_form_settings')[0].values).toMatchObject({
      send_paused_at: null, send_paused_reason: null, backoff_until: null, consecutive_failures: 0, consecutive_uncertain: 0, consecutive_presend: 0,
    })
  })

  it('resumeSending refuses while the form has changed since approval', async () => {
    seed({ settings: { send_paused_at: '2026-11-12T01:00:00Z', send_paused_reason: 'form_changed' }, mcdo: { approved_hash: 'older' } })
    expect(await resumeSending()).toHaveProperty('error')
    expect(db.writes).toHaveLength(0)
  })
})

describe('form definition', () => {
  it('approveFormDefinition refuses a stale hash and writes nothing', async () => {
    const res = await approveFormDefinition('test', 'a-hash-the-admin-saw-earlier')
    expect(res).toMatchObject({ error: expect.stringMatching(/changed|refresh/i) })
    expect(db.writes).toHaveLength(0)
  })

  it('approves only the stored hash, then re-checks rows held form_changed (mcdo target)', async () => {
    seed({ mcdo: { approved_hash: null } })
    db.tables.uir_mcdo_sends = [
      { uir_id: UIR_A, state: 'held', hold_reasons: ['form_changed'] },
      { uir_id: UIR_B, state: 'held', hold_reasons: ['no_store_link'] },
    ]
    const res = await approveFormDefinition('mcdo', FINGERPRINT)
    expect(res).toMatchObject({ ok: true })
    expect(written('mcdo_form_targets')[0].values).toMatchObject({ approved_hash: FINGERPRINT })
    const inv = db.rpcs.filter((r) => r.fn === 'invalidate_mcdo_sends')
    expect(inv).toHaveLength(1)
    expect(inv[0].args.p_uir_ids).toEqual([UIR_A])
  })

  it('refuses to approve a definition that lacks the questions the sender needs', async () => {
    seed({ mcdo: { definition: { ...DEF, questions: [] }, definition_hash: 'empty-hash', approved_hash: null } })
    expect(await approveFormDefinition('mcdo', 'empty-hash')).toMatchObject({ error: expect.stringMatching(/question/i) })
    expect(db.writes).toHaveLength(0)
  })

  it('refreshFormDefinition (test) fetches the stored test address, stores the definition and its hash', async () => {
    const res = await refreshFormDefinition('test')
    expect(res).toMatchObject({ ok: true, data: { hash: FINGERPRINT, approved: true, changed: false } })
    expect(mocks.fetchDef).toHaveBeenCalledTimes(1)
    expect(mocks.fetchDef.mock.calls[0][0]).toMatchObject({ target: 'test', formId: 'TESTFORMID456' })
    expect(written('mcdo_form_targets')[0].values).toMatchObject({ definition_hash: FINGERPRINT })
  })

  it('refreshFormDefinition (mcdo) refuses off-production without any request', async () => {
    mocks.mcdoCfg.mockReturnValue(null)
    expect(await refreshFormDefinition('mcdo')).toHaveProperty('error')
    expect(mocks.fetchDef).not.toHaveBeenCalled()
    expect(db.writes).toHaveLength(0)
  })

  it('refreshFormDefinition reports a fixed sentence when the form cannot be read', async () => {
    mocks.fetchDef.mockResolvedValue({ ok: false, reason: 'http_error', httpStatus: 503 })
    const res = await refreshFormDefinition('test')
    expect(res).toMatchObject({ error: expect.stringMatching(/try again/i) })
    expect(db.writes).toHaveLength(0)
  })
})

describe('saveFormTarget', () => {
  it("refuses a test address that is McDo's own form: no request, nothing stored", async () => {
    const res = await saveFormTarget({ target: 'test', formUrl: `https://forms.office.com/Pages/ResponsePage.aspx?id=${MCDO_ID.toLowerCase()}` })
    expect(res).toMatchObject({ error: expect.stringMatching(/McDo/i) })
    expect(mocks.fetchDef).not.toHaveBeenCalled()
    expect(mocks.submit).not.toHaveBeenCalled()
    expect(db.writes).toHaveLength(0)
  })

  it('refuses a host that is not Microsoft Forms', async () => {
    expect(await saveFormTarget({ target: 'test', formUrl: 'https://example.com/?id=abc' })).toHaveProperty('error')
    expect(db.writes).toHaveLength(0)
  })

  it('refuses any target but test', async () => {
    // @ts-expect-error the McDo address lives only in env
    expect(await saveFormTarget({ target: 'mcdo', formUrl: TEST_URL })).toHaveProperty('error')
    expect(db.writes).toHaveLength(0)
  })

  it('stores a valid test address, clears the old definition and approval, and never logs the address', async () => {
    const res = await saveFormTarget({ target: 'test', formUrl: TEST_URL })
    expect(res).toMatchObject({ ok: true })
    expect(written('mcdo_form_targets')[0].values).toMatchObject({
      form_id: 'TESTFORMID456', definition: null, definition_hash: null, approved_hash: null,
    })
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain('TESTFORMID456')
  })

  it('still applies the allowlist when no McDo id is known (preview)', async () => {
    mocks.mcdoCfg.mockReturnValue(null)
    expect(await saveFormTarget({ target: 'test', formUrl: 'http://forms.office.com/?id=abc' })).toHaveProperty('error')
    expect(await saveFormTarget({ target: 'test', formUrl: TEST_URL })).toMatchObject({ ok: true })
  })
})

describe('saveTypeMapping', () => {
  const good = { ourColour: 'red' as const, ourType: 'Defective Equipment', mcdoType: 'Defective CCTV System', ongoing: false, caseClosed: false, active: true }

  it('refuses a McDo type that is not a live choice (whitespace-sensitive) and writes nothing', async () => {
    const res = await saveTypeMapping({ ...good, mcdoType: 'Defective CCTV System ' })
    expect(res).toMatchObject({ error: expect.stringMatching(/choice|form/i) })
    expect(db.writes).toHaveLength(0)
    expect(db.rpcs).toHaveLength(0)
  })

  it('saves a live choice through ONE RPC that writes the mapping, bumps mapping_version and re-checks that type', async () => {
    const res = await saveTypeMapping({ ...good, id: 7 })
    expect(res).toMatchObject({ ok: true })
    const saves = db.rpcs.filter((r) => r.fn === 'mcdo_save_type_mapping')
    expect(saves).toHaveLength(1)
    expect(saves[0].args).toEqual({
      p_id: 7, p_colour: 'red', p_type: 'Defective Equipment', p_mcdo_type: 'Defective CCTV System', p_ongoing: false, p_active: true, p_actor: 'admin-1', p_case_closed: false,
    })
    // no separate writes: a sender could slip between them
    expect(written('mcdo_type_mappings')).toHaveLength(0)
    expect(written('mcdo_form_settings')).toHaveLength(0)
    expect(db.rpcs.filter((r) => r.fn === 'invalidate_mcdo_sends')).toHaveLength(0)
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })

  it('passes the send-as-CASE-CLOSED tick to the RPC and records it in the audit event', async () => {
    expect(await saveTypeMapping({ ...good, id: 7, caseClosed: true })).toMatchObject({ ok: true })
    const save = db.rpcs.find((r) => r.fn === 'mcdo_save_type_mapping')
    expect(save?.args).toMatchObject({ p_case_closed: true })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ case_closed: true }) }))
  })

  it('refuses a missing / non-boolean case-closed tick and writes nothing', async () => {
    const res = await saveTypeMapping({ ...good, caseClosed: undefined as unknown as boolean })
    expect(res).toMatchObject({ error: expect.stringMatching(/CASE CLOSED/) })
    expect(db.rpcs).toHaveLength(0)
  })

  it('an RPC failure is reported with the fixed retry message, with no audit event and no page refresh', async () => {
    db.rpcError.mcdo_save_type_mapping = { code: 'XX000' }
    const res = await saveTypeMapping({ ...good, id: 7 })
    expect(res).toEqual({ error: 'Could not save that. Reload and try again.' })
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(mocks.revalidate).not.toHaveBeenCalled()
  })

  it('a duplicate (23505) on a new mapping says the type already has one; any other code is the retry message', async () => {
    db.tables.mcdo_type_mappings = []
    db.rpcError.mcdo_save_type_mapping = { code: '23505' }
    expect(await saveTypeMapping(good)).toEqual({ error: 'That type already has a mapping. Edit the existing one.' })
    db.rpcError.mcdo_save_type_mapping = { code: 'XX000' }
    expect(await saveTypeMapping(good)).toEqual({ error: 'Could not save that. Reload and try again.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  describe('a deadlock (40P01) is retried: the RPC rolled back as one transaction, so trying again is safe', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())
    const saves = () => db.rpcs.filter((r) => r.fn === 'mcdo_save_type_mapping')

    it('one deadlock then success: saved on the second try, audited once', async () => {
      db.rpcErrorSeq.mcdo_save_type_mapping = [{ code: '40P01' }]
      const p = saveTypeMapping({ ...good, id: 7 })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await p).toMatchObject({ ok: true })
      expect(saves()).toHaveLength(2)
      expect(mocks.audit).toHaveBeenCalledTimes(1)
    })

    it('a persistent deadlock gives up after three tries with the retry message and no audit', async () => {
      db.rpcError.mcdo_save_type_mapping = { code: '40P01' }
      const p = saveTypeMapping({ ...good, id: 7 })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await p).toEqual({ error: 'Could not save that. Reload and try again.' })
      expect(saves()).toHaveLength(3)
      expect(mocks.audit).not.toHaveBeenCalled()
      expect(mocks.revalidate).not.toHaveBeenCalled()
    })

    it('any other error code is not retried', async () => {
      db.rpcError.mcdo_save_type_mapping = { code: 'XX000' }
      expect(await saveTypeMapping({ ...good, id: 7 })).toEqual({ error: 'Could not save that. Reload and try again.' })
      expect(saves()).toHaveLength(1)
    })
  })

  it('allows an explicit "hold" mapping (null McDo type)', async () => {
    expect(await saveTypeMapping({ ...good, id: 7, mcdoType: null })).toMatchObject({ ok: true })
    expect(db.rpcs.find((r) => r.fn === 'mcdo_save_type_mapping')?.args).toMatchObject({ p_id: 7, p_mcdo_type: null })
  })

  it('creates a new mapping row when there is no id', async () => {
    seed()
    db.tables.mcdo_type_mappings = []
    expect(await saveTypeMapping(good)).toMatchObject({ ok: true })
    expect(db.rpcs.find((r) => r.fn === 'mcdo_save_type_mapping')?.args).toMatchObject({ p_id: null, p_colour: 'red', p_type: 'Defective Equipment' })
  })

  it('refuses an empty our-type and an unknown colour', async () => {
    expect(await saveTypeMapping({ ...good, ourType: '  ' })).toHaveProperty('error')
    // @ts-expect-error not a colour
    expect(await saveTypeMapping({ ...good, ourColour: 'purple' })).toHaveProperty('error')
    expect(db.writes).toHaveLength(0)
  })
})

describe('confirmImport', () => {
  it('refuses when no import has finished and names the step', async () => {
    const res = await confirmImport()
    expect(res).toMatchObject({ error: expect.stringMatching(/import/i) })
    expect(db.writes).toHaveLength(0)
  })

  it('records who and when, and marks the import confirmed', async () => {
    db.tables.mcdo_form_imports = [{ id: 'imp-1', status: 'finished', summary: { matched: 90, eaglewatchRows: 100 } }]
    expect(await confirmImport()).toMatchObject({ ok: true })
    expect(written('mcdo_form_settings')[0].values).toMatchObject({ import_confirmed_by: 'admin-1' })
    expect(written('mcdo_form_settings')[0].values.import_confirmed_at).toBeTruthy()
    expect(written('mcdo_form_imports')[0].values).toMatchObject({ status: 'confirmed', confirmed_by: 'admin-1' })
  })
})

describe('confirmImport while the import is still being matched', () => {
  it('refuses a finished import whose summary is not stored yet, and writes nothing', async () => {
    db.tables.mcdo_form_imports = [{ id: 'imp-1', status: 'finished', summary: null }]
    expect(await confirmImport()).toMatchObject({ error: expect.stringMatching(/still being matched/i) })
    expect(await confirmImport('imp-1')).toMatchObject({ error: expect.stringMatching(/still being matched/i) })
    expect(db.writes).toHaveLength(0)
  })
})

describe('testSend', () => {
  it('leaves delivery state unchanged and records test attempts only', async () => {
    db.rpcResult.mcdo_test_begin_attempt = () => 'attempt-1'
    const res = await testSend({ uirIds: [UIR_A] })
    expect(res).toMatchObject({ ok: true, data: { results: [{ uirId: UIR_A, status: 'sent', receiptId: '9001' }] } })

    // the POST went to the TEST target, never to McDo
    expect(mocks.submit).toHaveBeenCalledTimes(1)
    expect(mocks.submit.mock.calls[0][0]).toMatchObject({ target: 'test', formId: 'TESTFORMID456' })

    const fns = db.rpcs.map((r) => r.fn)
    expect(fns.filter((f) => f === 'mcdo_test_begin_attempt')).toHaveLength(1)
    expect(fns.filter((f) => f === 'mcdo_test_finish_attempt')).toHaveLength(1)
    for (const f of SEND_TABLE_RPCS) expect(fns).not.toContain(f)
    expect(fns).not.toContain('mcdo_send_lease_acquire')
    expect(written('uir_mcdo_sends')).toHaveLength(0)
    expect(db.tables.uir_mcdo_sends[0]).toMatchObject({ state: 'queued', lane: 'backlog', input_rev: 2 })

    expect(db.rpcs.find((r) => r.fn === 'mcdo_test_begin_attempt')?.args).toMatchObject({ p_uir: UIR_A, p_actor: 'admin-1', p_mcdo_form_id: MCDO_ID })
    expect(db.rpcs.find((r) => r.fn === 'mcdo_test_finish_attempt')?.args).toMatchObject({ p_attempt: 'attempt-1', p_outcome: 'sent', p_response_id: '9001' })
  })

  it("shows each payload and says test responses are not in McDo's form", async () => {
    db.rpcResult.mcdo_test_begin_attempt = () => 'attempt-1'
    const res = (await testSend({ uirIds: [UIR_A] })) as any
    const payload = res.data.results[0].payload as Array<{ question: string; answer: string }>
    expect(payload.length).toBe(17)
    expect(payload.some((p) => p.answer === 'SG Juan Dela Cruz')).toBe(true)
    expect(res.data.note).toMatch(/not in McDo/i)
  })

  it('refuses when the test form definition is not the approved one, with zero requests', async () => {
    seed({ test: { approved_hash: 'older-hash' } })
    const res = await testSend({ uirIds: [UIR_A] })
    expect(res).toMatchObject({ error: expect.stringMatching(/approve/i) })
    expect(mocks.submit).not.toHaveBeenCalled()
    expect(db.rpcs).toHaveLength(0)
  })

  it("refuses at dispatch when the stored test address has become McDo's id", async () => {
    seed({ test: { form_url: `https://forms.office.com/Pages/ResponsePage.aspx?id=${MCDO_ID}` } })
    const res = await testSend({ uirIds: [UIR_A] })
    expect(res).toHaveProperty('error')
    expect(mocks.fetchDef).not.toHaveBeenCalled()
    expect(mocks.submit).not.toHaveBeenCalled()
  })

  it('does not POST when the database refuses the attempt', async () => {
    db.rpcResult.mcdo_test_begin_attempt = () => null
    const res = (await testSend({ uirIds: [UIR_A] })) as any
    expect(res.data.results[0]).toMatchObject({ uirId: UIR_A, status: 'refused' })
    expect(mocks.submit).not.toHaveBeenCalled()
  })

  it('reports holds instead of sending a UIR that cannot build a payload', async () => {
    mocks.facts.current.get(UIR_A).store = null
    const res = (await testSend({ uirIds: [UIR_A] })) as any
    expect(res.data.results[0]).toMatchObject({ status: 'held', holds: ['no_store_link'] })
    expect(mocks.submit).not.toHaveBeenCalled()
  })

  it('a franchise post reports skipped_franchise even if its persisted state is stale', async () => {
    // persisted state is still 'queued' (the reset has not run yet); the current post decides
    mocks.facts.current.get(UIR_A).franchise = true
    const res = (await testSend({ uirIds: [UIR_A] })) as any
    expect(res.data.results[0]).toMatchObject({ uirId: UIR_A, status: 'skipped_franchise' })
    expect(mocks.submit).not.toHaveBeenCalled()
    expect(db.rpcs.map((r) => r.fn)).not.toContain('mcdo_test_begin_attempt')
  })

  it('stops the run after the first unusable reply and marks the rest not run', async () => {
    db.tables.uir_mcdo_sends.push({ uir_id: UIR_B, lane: 'backlog', state: 'queued', input_rev: 1 })
    mocks.facts.current.set(UIR_B, { ...mocks.facts.current.get(UIR_A), uirId: UIR_B })
    db.rpcResult.mcdo_test_begin_attempt = () => 'attempt-x'
    mocks.submit.mockResolvedValueOnce({ kind: 'uncertain', reason: 'timeout', httpStatus: null })
    const res = (await testSend({ uirIds: [UIR_A, UIR_B] })) as any
    expect(res.data.results.map((r: any) => r.status)).toEqual(['uncertain', 'not_run'])
    expect(mocks.submit).toHaveBeenCalledTimes(1)
    expect(db.rpcs.find((r) => r.fn === 'mcdo_test_finish_attempt')?.args).toMatchObject({ p_outcome: 'uncertain' })
  })

  it('runs the classifier and the AI pre-send for the chosen rows only', async () => {
    db.rpcResult.mcdo_test_begin_attempt = () => 'attempt-1'
    await testSend({ uirIds: [UIR_A] })
    expect(mocks.classify).toHaveBeenCalledWith(expect.objectContaining({ uirIds: [UIR_A] }))
    expect(mocks.presend).toHaveBeenCalledWith(expect.objectContaining({ uirIds: [UIR_A] }))
  })

  it('refuses more than 20 rows, a bad id, and an empty request', async () => {
    const many = Array.from({ length: 21 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect(await testSend({ uirIds: many })).toHaveProperty('error')
    expect(await testSend({ uirIds: ['not-a-uuid'] })).toHaveProperty('error')
    expect(await testSend({})).toHaveProperty('error')
    expect(await testSend({ nextN: 21 })).toHaveProperty('error')
    expect(mocks.submit).not.toHaveBeenCalled()
  })

  it('nextN picks the next queued rows, new lane first', async () => {
    db.tables.uir_mcdo_sends = [
      { uir_id: UIR_B, lane: 'backlog', state: 'queued', incident_day: '2026-01-01', filed_at: '2026-01-01T00:00:00Z' },
      { uir_id: UIR_A, lane: 'new', state: 'queued', incident_day: '2026-11-03', filed_at: '2026-11-03T00:00:00Z', input_rev: 1 },
    ]
    mocks.facts.current.set(UIR_B, { ...mocks.facts.current.get(UIR_A), uirId: UIR_B })
    db.rpcResult.mcdo_test_begin_attempt = () => 'a'
    const res = (await testSend({ nextN: 1 })) as any
    expect(res.data.results.map((r: any) => r.uirId)).toEqual([UIR_A])
  })
})
