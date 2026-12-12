// lib/ias/__tests__/grammar-wiring.test.ts
// Task C7: the filing recorder in saveIasRecord (typed 4th param) and the
// gate + recorder in editIasIncident. Every wiring change must be a no-op when
// the grammar param is absent.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const order: string[] = []
const dbCalls: string[] = []
const recorded: unknown[] = []
const audited: unknown[] = []
const gateCalls: string[] = []

vi.mock('@/lib/reports/filing-gates', () => ({
  gateIasIncidentEdit: vi.fn(async (id: string) => {
    order.push('gate'); gateCalls.push(id)
    return s.gate ?? { ok: true, access: { userId: 'u1' } }
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => (s.adminSectionEdit ?? { ok: true, access: {} })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  requireDisciplineEditor: vi.fn(async () => (s.disciplineEditor ?? { ok: true, access: { userId: 'u1' } })),
  requireDisciplineViewer: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => (s.rate ?? { allowed: true })),
  rateLimitError: vi.fn(() => ({ message: 'slow down' })),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async (e: unknown) => { order.push('audit'); audited.push(e) }),
  AUDIT_ACTIONS: { ias: { edit: 'ias_record.edit', void: 'ias_record.void', unvoid: 'ias_record.unvoid' } },
}))
vi.mock('@/lib/ias/blotter', () => ({ formatBlotterCase: () => 'BC-2026-0001' }))
vi.mock('@/lib/ias/void-cleanup', () => ({ planVoidCleanup: vi.fn() }))
vi.mock('@/lib/datetime/pht', () => ({ phtLocalToIso: (v: string | null) => v, todayPHT: () => '2026-10-01' }))
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingBestEffort: vi.fn(async (input: unknown) => { order.push('record'); recorded.push(input) }),
  iasRef: (id: string) => `ias_records:${id}`,
}))
// saveIasRecord's UPDATE branch reads the parent-acknowledgment row and writes
// the record on the USER client; createAdminClient() is used only for the
// next_ias_blotter_no RPC (create branch) and by editIasIncident.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => { dbCalls.push(`user.${table}.select`); return { data: (s.parent as unknown) ?? null } } }) }),
      update: (patch: Record<string, unknown>) => ({
        eq: () => {
          const run = async (withRows: boolean) => {
            order.push('write'); dbCalls.push(`user.${table}.update${withRows ? '+select' : ''}`); s.lastUpdate = patch
            return { data: withRows ? ((s.updatedRows as unknown) ?? [{ id: 'ias-1' }]) : null, error: (s.updateError as unknown) ?? null }
          }
          // Awaitable as-is (no grammar) or chained with .select('id') (grammar present).
          return { then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run(false).then(res, rej), select: () => run(true) }
        },
      }),
      insert: (payload: Record<string, unknown>) => ({
        select: () => ({ single: async () => { order.push('write'); dbCalls.push(`user.${table}.insert`); s.lastInsert = payload; return { data: { id: 'ias-new' }, error: (s.insertError as unknown) ?? null } } }),
      }),
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (name: string) => { dbCalls.push(`admin.rpc.${name}`); return { data: 1, error: null } },
    from: (table: string) => ({
      update: (patch: Record<string, unknown>) => ({
        eq: async () => { order.push('write'); dbCalls.push(`admin.${table}.update`); s.lastAdminUpdate = patch; return { error: (s.adminUpdateError as unknown) ?? null } },
      }),
    }),
  }),
}))

beforeEach(() => {
  for (const k of Object.keys(s)) delete s[k]
  order.length = 0; dbCalls.length = 0; recorded.length = 0; audited.length = 0; gateCalls.length = 0
})

import { saveIasRecord } from '@/app/dashboard/admin/deployment/guard-movement/actions-ias'
import { editIasIncident } from '../correction-actions'
import { persistedForm } from '@/lib/ai-grammar/filing-normalise'

const TOKEN = '22222222-2222-4222-8222-222222222222'
const CHECK = '33333333-3333-4333-8333-333333333333'

describe('saveIasRecord — recorder wiring', () => {
  it('update: records against ias_records:<id> with what the action wrote, after the audit log', async () => {
    const res = await saveIasRecord(
      { deviation: 'Written deviation.', incident_who: null, action_taken: undefined } as never, 'ias-1',
      { token: TOKEN, decisions: [{ checkId: CHECK, finalText: 'client claims something else' }] },
    )
    expect(res).toEqual({ ok: true, id: 'ias-1' })
    expect(recorded).toEqual([{
      kind: 'ias', surface: 'ias-save', actor: 'u1', token: TOKEN,
      target: { reportRef: 'ias_records:ias-1' },
      // from the persisted payload — never the client's decisions[].finalText
      saved: { deviation: 'Written deviation.', incident_who: null },
      decisions: [{ checkId: CHECK, finalText: 'client claims something else' }],
    }])
    expect(order).toEqual(['write', 'audit', 'record'])
  })

  it('update: only the five narrative fields are keyed (no datetime/Section C columns)', async () => {
    await saveIasRecord(
      { deviation: 'd', incident_when: '2026-10-01T08:00', time_observed: '2026-10-01T08:00', commander_signed_at: 'x' } as never, 'ias-1',
      { token: TOKEN, decisions: [] },
    )
    expect((recorded[0] as { saved: unknown }).saved).toEqual({ deviation: 'd' })
  })

  it('create: records against the new id, after the create audit log', async () => {
    const res = await saveIasRecord(
      { incident_what: 'What happened.' } as never, null,
      { token: TOKEN, decisions: [{ checkId: CHECK, finalText: 'What happened.' }] },
    )
    expect(res).toEqual({ ok: true, id: 'ias-new' })
    expect(recorded).toEqual([{
      kind: 'ias', surface: 'ias-save', actor: 'u1', token: TOKEN,
      target: { reportRef: 'ias_records:ias-new' },
      saved: { incident_what: 'What happened.' },
      decisions: [{ checkId: CHECK, finalText: 'What happened.' }],
    }])
    expect(order).toEqual(['write', 'audit', 'record'])
  })

  it('never records on an error path (write error, frozen parent, rate limit, auth)', async () => {
    const g = { token: TOKEN, decisions: [] }
    s.updateError = { message: 'boom' }
    expect(await saveIasRecord({ deviation: 'x' } as never, 'ias-1', g)).toEqual({ ok: false, error: 'boom' })
    delete s.updateError
    s.parent = { guard_movement_reports: { review_status: 'acknowledged' } }
    expect((await saveIasRecord({ deviation: 'x' } as never, 'ias-1', g)).ok).toBe(false)
    delete s.parent
    s.insertError = { message: 'nope' }
    expect(await saveIasRecord({ deviation: 'x' } as never, null, g)).toEqual({ ok: false, error: 'nope' })
    delete s.insertError
    s.rate = { allowed: false }
    expect((await saveIasRecord({ deviation: 'x' } as never, null, g)).ok).toBe(false)
    delete s.rate
    s.adminSectionEdit = { ok: false, error: 'no' }
    expect((await saveIasRecord({ deviation: 'x' } as never, null, g)).ok).toBe(false)
    expect(recorded).toHaveLength(0)
  })

  it('no grammar param: identical DB calls, recorder never called (update)', async () => {
    const res = await saveIasRecord({ deviation: 'x' } as never, 'ias-1')
    expect(res).toEqual({ ok: true, id: 'ias-1' })
    expect(recorded).toHaveLength(0)
    expect(order).toEqual(['write', 'audit'])
    expect(dbCalls).toEqual(['user.ias_records.select', 'user.ias_records.update'])
  })

  it('update with grammar: a 0-row UPDATE (RLS no-op) is NOT recorded, and the return is unchanged', async () => {
    s.updatedRows = []
    const res = await saveIasRecord(
      { deviation: 'x' } as never, 'ias-1',
      { token: TOKEN, decisions: [{ checkId: CHECK, finalText: 'y' }] },
    )
    expect(res).toEqual({ ok: true, id: 'ias-1' })
    expect(recorded).toHaveLength(0)
    expect(dbCalls).toContain('user.ias_records.update+select')
  })

  it('no grammar param: identical DB calls, recorder never called (create)', async () => {
    const res = await saveIasRecord({ deviation: 'x' } as never, null)
    expect(res).toEqual({ ok: true, id: 'ias-new' })
    expect(recorded).toHaveLength(0)
    expect(order).toEqual(['write', 'audit'])
    expect(dbCalls).toEqual(['admin.rpc.next_ias_blotter_no', 'user.ias_records.insert'])
  })
})

describe('editIasIncident — gate + recorder wiring', () => {
  it('denies exactly as gateIasIncidentEdit says, without recording', async () => {
    s.gate = { ok: false, error: 'This IAS is voided — un-void it before editing.' }
    const res = await editIasIncident({ iasId: 'ias-1', fields: { deviation: 'x' }, reason: 'typo' },
      { token: TOKEN, decisions: [] })
    expect(res).toEqual({ ok: false, error: 'This IAS is voided — un-void it before editing.' })
    expect(recorded).toHaveLength(0)
    expect(dbCalls).toEqual([])
  })

  it('an empty reason wins over the gate (reason is checked first)', async () => {
    const res = await editIasIncident({ iasId: 'ias-1', fields: { deviation: 'x' }, reason: '   ' })
    expect(res).toEqual({ ok: false, error: 'A reason is required to edit an IAS.' })
    expect(gateCalls).toEqual([])
  })

  it('unauthorized + empty reason gets the auth denial, with no lookup (original order: auth -> reason -> lookup)', async () => {
    s.disciplineEditor = { ok: false, error: 'Discipline editors only.' }
    const res = await editIasIncident({ iasId: 'ias-1', fields: { deviation: 'x' }, reason: '' })
    expect(res).toEqual({ ok: false, error: 'Discipline editors only.' })
    expect(gateCalls).toEqual([])
    expect(dbCalls).toEqual([])
  })

  it('uses the gate access as the actor and patch author', async () => {
    s.gate = { ok: true, access: { userId: 'gate-user' } }
    await editIasIncident({ iasId: 'ias-1', fields: { deviation: 'x' }, reason: 'typo' })
    expect(s.lastAdminUpdate).toEqual({ updated_by: 'gate-user', deviation: 'x' })
    expect(gateCalls).toEqual(['ias-1'])
  })

  it('records after the audit log, keyed by field, from the patch the action wrote', async () => {
    const res = await editIasIncident(
      { iasId: 'ias-1', fields: { deviation: 'Corrected deviation text.', incident_when: '2026-10-01T08:00', incident_why: null }, reason: 'typo' },
      { token: TOKEN, decisions: [{ checkId: CHECK, finalText: 'client claim' }] },
    )
    expect(res).toEqual({ ok: true })
    expect(recorded).toEqual([{
      kind: 'ias', surface: 'ias-edit', actor: 'u1', token: TOKEN,
      target: { reportRef: 'ias_records:ias-1' },
      // narrative fields only: incident_when is a timestamp column, not graded
      saved: { deviation: 'Corrected deviation text.', incident_why: null },
      decisions: [{ checkId: CHECK, finalText: 'client claim' }],
    }])
    expect(audited).toHaveLength(1)
    expect(order).toEqual(['gate', 'write', 'audit', 'record'])
  })

  it('never records on an error path (nothing to update, write error)', async () => {
    const g = { token: TOKEN, decisions: [] }
    expect((await editIasIncident({ iasId: 'ias-1', fields: {}, reason: 'typo' }, g)).ok).toBe(false)
    s.adminUpdateError = { message: 'db down' }
    expect(await editIasIncident({ iasId: 'ias-1', fields: { deviation: 'x' }, reason: 'typo' }, g))
      .toEqual({ ok: false, error: 'Failed to edit: db down' })
    expect(recorded).toHaveLength(0)
  })

  it('no grammar param: identical DB calls, recorder never called', async () => {
    const res = await editIasIncident({ iasId: 'ias-1', fields: { deviation: 'x' }, reason: 'typo' })
    expect(res).toEqual({ ok: true })
    expect(recorded).toHaveLength(0)
    expect(dbCalls).toEqual(['admin.ias_records.update'])
    expect(order).toEqual(['gate', 'write', 'audit'])
  })
})

// 3b: the filing step reviews text in its PERSISTED form (persistedForm) and records use/keep/edit by comparing
// that with what the action saved, character for character. The sheet persists as-is (saveIasRecord spreads the
// draft); EditIasForm sends `value || null`. Both must agree with persistedForm for every text the step can send.
// MUTATION: make persistedForm trim the 'untrimmed' fields (lib/ai-grammar/filing-normalise.ts) -> red on the padded cases.
describe('persisted-form parity (3b)', () => {
  it.each(['  padded  ', 'plain', 'line one\nline two  ', 'ñandú  ', 'abc'])('saveIasRecord saves %j exactly as persistedForm says', async (raw) => {
    recorded.length = 0
    await saveIasRecord({ incident_what: raw } as never, 'ias-1', { token: TOKEN, decisions: [] })
    expect((recorded[0] as { saved: Record<string, unknown> }).saved.incident_what).toBe(persistedForm('incident_what', raw))
  })
  it.each(['  padded  ', 'plain', ''])('editIasIncident stores what EditIasForm sends (`value || null`) for %j — persistedForm agrees', async (raw) => {
    recorded.length = 0
    await editIasIncident({ iasId: 'ias-1', fields: { incident_what: raw || null }, reason: 'typo' }, { token: TOKEN, decisions: [] })
    expect((recorded[0] as { saved: Record<string, unknown> }).saved.incident_what).toBe(persistedForm('incident_what', raw))
  })
})
