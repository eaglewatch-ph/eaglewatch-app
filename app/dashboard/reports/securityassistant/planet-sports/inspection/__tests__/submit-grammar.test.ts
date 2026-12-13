// app/dashboard/reports/securityassistant/planet-sports/inspection/__tests__/submit-grammar.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const order: string[] = []
const dbCalls: string[] = []
const gateCalls: unknown[][] = []
const recorded: Array<{ opts: Record<string, unknown>; built: unknown }> = []
const writtenPayloads: Array<Record<string, unknown>> = []

const revalidated: string[] = []
vi.mock('next/cache', () => ({ revalidatePath: vi.fn((p: string) => { revalidated.push(p) }) }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))
vi.mock('@/lib/reports/filing-gates', () => ({
  gateInspectionFiling: vi.fn(async (...a: unknown[]) => { order.push('gate'); gateCalls.push(a); return s.gate ?? { ok: true, userId: 'u1', employeeId: 'sa1' } }),
  gateInspectionEdit: vi.fn(async (...a: unknown[]) => { order.push('editGate'); gateCalls.push(a); return s.editGate ?? { ok: true, row: { submitted_by: 'u1', photo_url: null } } }),
}))
// submitSAInspectionSP still calls requireUser() directly (identity before the probe).
vi.mock('@/lib/auth', () => ({
  requireUser: vi.fn(async () => ({ id: 'u1', email: 'u1@example.test' })),
  requireSaOrAdmin: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { order.push('rate'); return s.rate ?? { allowed: true } }),
  rateLimitError: vi.fn(() => ({ message: 'slow down' })),
}))
// Mirrors the real recordFilingFromForm contract: absent fields => build never runs.
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingFromForm: vi.fn(async (fd: FormData, opts: { build: () => unknown }) => {
    order.push('record')
    if (!fd.get('__grammar_token')) return
    try { recorded.push({ opts, built: opts.build() }) } catch { /* real helper contains build faults */ }
  }),
  inspectionRef: (table: string, id: string) => `${table}:${id}`,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
  // the store-check reads (clients: earliest row via order + limit; detachments): always the own client's single_post store
  const storeQ: Record<string, unknown> = {}
  storeQ.order = () => storeQ
  storeQ.limit = () => storeQ
  storeQ.maybeSingle = async () => ({ data: { id: 'c-own', client_id: 'c-own', status: 'single_post' }, error: null })
  return ({
    // updateSAInspectionSP calls supabase.auth.getUser() directly (gateInspectionEdit
    // returns only the row, no userId) — needed for uploadPhoto and the recorder actor.
    auth: { getUser: async () => ({ data: { user: s.authUser === null ? null : { id: 'u1' } } }) },
    from: (tbl: string) => tbl === 'clients' || tbl === 'detachments'
      // the store check (own client, store belongs to it): not part of the probe/insert ordering under test
      ? { select: () => ({ eq: () => storeQ }) }
      : ({
      select: () => { const q = { eq: () => q, maybeSingle: async () => { order.push('probe'); dbCalls.push('probe'); return { data: ((order.includes('insert') && s.racedRow) || s.existingRow || null) as unknown } } }; return q },
      insert: (payload: Record<string, unknown>) => {
        writtenPayloads.push(payload)
        const result = { data: null, error: s.insertError ?? null }
        return {
          select: (cols: string) => ({ single: async () => { order.push('insert'); dbCalls.push(`insert+select(${cols})`); return { data: s.inserted ?? { id: 'insp-1' }, error: s.insertError ?? null } } }),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => { order.push('insert'); dbCalls.push('insert'); return Promise.resolve(result).then(res, rej) },
        }
      },
      update: (payload: Record<string, unknown>) => {
        writtenPayloads.push(payload)
        return {
          eq: () => ({
            select: (cols: string) => ({ then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => { order.push('update'); dbCalls.push(`update+select(${cols})`); return Promise.resolve({ data: s.updatedRows ?? [{ id: 'insp-1' }], error: s.updateError ?? null }).then(res, rej) } }),
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => { order.push('update'); dbCalls.push('update'); return Promise.resolve({ data: null, error: s.updateError ?? null }).then(res, rej) },
          }),
        }
      },
    }),
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: { publicUrl: 'https://x' } }) }) },
  })},
}))

beforeEach(() => {
  for (const k of Object.keys(s)) delete s[k]
  order.length = 0; dbCalls.length = 0; gateCalls.length = 0; recorded.length = 0; writtenPayloads.length = 0; revalidated.length = 0
})

import { submitSAInspectionSP, updateSAInspectionSP } from '../actions'
import { persistedForm } from '@/lib/ai-grammar/filing-normalise'
import { overTheWire } from '@/lib/ai-grammar/__tests__/multipart-wire'

function fd(entries: Record<string, string>) {
  const f = new FormData()
  f.set('detachment_id', 'd-own')   // a store is required on submit
  for (const [k, v] of Object.entries(entries)) f.set(k, v)
  return f
}
const TABLE = 'sa_inspections_planet_sports_sp'
const NOTHING_SAVED = 'Nothing was saved — this inspection may have been deleted or you no longer have access. Reload and try again.'
const REDIRECT = { digest: expect.stringContaining('NEXT_REDIRECT;replace;/dashboard/reports/securityassistant/soundoff/inspection/planet-sports?flash=sa_insp_sp_ps_submitted') }

describe('submitSAInspectionSP (Planet Sports) — gate + recorder wiring', () => {
  it('denies exactly as gateInspectionFiling says, after the rate limit, writing and recording nothing', async () => {
    s.gate = { ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' }
    expect(await submitSAInspectionSP({}, fd({}))).toEqual({ error: 'No employee record linked to your account. Ask an admin to link your account.' })
    expect(gateCalls).toEqual([[TABLE]])
    expect(order).toContain('rate')
    expect(dbCalls).not.toContain('insert')
    expect(recorded).toHaveLength(0)
  })

  it('rate-limit denial message is unchanged (and wins over a gate denial); nothing is written or recorded', async () => {
    s.rate = { allowed: false }
    s.gate = { ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' }
    expect(await submitSAInspectionSP({}, fd({}))).toEqual({ error: 'slow down' })
    expect(dbCalls).toEqual([])
    expect(recorded).toHaveLength(0)
  })

  it('both reads start, then rate limit -> insert -> record in order', async () => {
    await expect(submitSAInspectionSP({}, fd({ client_submission_id: 'csid-1' }))).rejects.toMatchObject(REDIRECT)
    expect(order.slice(0, 2).sort()).toEqual(['gate', 'probe'])
    expect(order.slice(2)).toEqual(['rate', 'insert', 'record'])
  })

  it('NO grammar fields: one plain insert (no RETURNING), build never runs, same redirect', async () => {
    await expect(submitSAInspectionSP({}, fd({ rm_mic_concerns: 'x' }))).rejects.toMatchObject(REDIRECT)
    expect(dbCalls).toEqual(['insert'])
    expect(recorded).toHaveLength(0)
    expect(writtenPayloads[0]).toMatchObject({ sa_id: 'sa1', submitted_by: 'u1', rm_mic_concerns: 'x' })
  })

  it('records against sa_inspections_planet_sports_sp:<id> when a grammar token is present', async () => {
    s.inserted = { id: 'insp-77' }
    const form = fd({
      rm_mic_concerns: 'wala pong konsern', sa_recommendation: 'ok naman',
      __grammar_token: 'tok-1', __grammar_decisions: '[]',
    })
    await expect(submitSAInspectionSP({}, form)).rejects.toMatchObject(REDIRECT)
    expect(dbCalls).toEqual(['insert+select(id)'])
    expect(recorded).toHaveLength(1)
    expect(recorded[0].opts).toMatchObject({ kind: 'inspection', surface: 'inspection-ps-submit', actor: 'u1' })
    expect(recorded[0].built).toEqual({
      target: { reportRef: 'sa_inspections_planet_sports_sp:insp-77' },
      saved: { rm_mic_concerns: 'wala pong konsern', sa_recommendation: 'ok naman' },
    })
  })

  it('P2-5: saved is the trimmed text the insert actually wrote, not the raw form value', async () => {
    const form = fd({
      rm_mic_concerns: '  wala pong konsern  ', sa_recommendation: '\tok naman\n',
      __grammar_token: 'tok-trim', __grammar_decisions: '[]',
    })
    await expect(submitSAInspectionSP({}, form)).rejects.toMatchObject(REDIRECT)
    const saved = (recorded[0].built as { saved: Record<string, unknown> }).saved
    expect(saved).toEqual({ rm_mic_concerns: 'wala pong konsern', sa_recommendation: 'ok naman' })
    expect(writtenPayloads[0]).toMatchObject(saved)
  })

  // MUTATION: make ruleFor('rm_mic_concerns') return 'untrimmed' in lib/ai-grammar/filing-normalise.ts -> this goes red
  it('persisted-form parity (3b): the insert AND the recorder `saved` equal persistedForm (trim) for padded / blank / whitespace-only text', async () => {
    for (const raw of ['  a b c  ', '\tok naman\n', 'plain', '   ', '', 'ñandú  ', '  line one\nline two  ']) {
      writtenPayloads.length = 0; recorded.length = 0
      const form = await overTheWire(fd({ rm_mic_concerns: raw, sa_recommendation: raw, __grammar_token: 'tok', __grammar_decisions: '[]' }))   // multipart: LF ⇒ CRLF
      await expect(submitSAInspectionSP({}, form)).rejects.toMatchObject(REDIRECT)
      const want = { rm_mic_concerns: persistedForm('rm_mic_concerns', raw), sa_recommendation: persistedForm('sa_recommendation', raw) }
      expect((recorded[0].built as { saved: unknown }).saved).toEqual(want)
      expect(writtenPayloads[0]).toMatchObject(want)
    }
  })

  it('does not record on an insert error', async () => {
    s.insertError = { message: 'db down' }
    const form = fd({ __grammar_token: 'tok-1', __grammar_decisions: '[]' })
    expect(await submitSAInspectionSP({}, form)).toEqual({ error: 'db down' })
    expect(order).not.toContain('record')
  })

  it('does not record on a racing-replay duplicate (23505 redirect)', async () => {
    s.insertError = { message: 'duplicate key value violates unique constraint "sa_inspections_planet_sports_sp_client_submission_id_key"', code: '23505' }
    s.racedRow = { id: 'insp-1' }   // the racing replay's own row, visible to the post-conflict read only once the insert ran
    const form = fd({ client_submission_id: 'csid-1', __grammar_token: 'tok-1', __grammar_decisions: '[]' })
    await expect(submitSAInspectionSP({}, form)).rejects.toMatchObject(REDIRECT)
    expect(order).not.toContain('record')
  })

  it('P2-8: a replay of an already-filed client_submission_id succeeds even when the gate would now deny', async () => {
    s.gate = { ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' }
    s.existingRow = { id: 'insp-1' }
    await expect(submitSAInspectionSP({}, fd({ client_submission_id: 'csid-1' }))).rejects.toMatchObject(REDIRECT)
    expect(order).not.toContain('rate')
    expect(order).not.toContain('insert')
  })
})

describe('updateSAInspectionSP (Planet Sports) — gate + recorder wiring', () => {
  it('denies exactly as gateInspectionEdit says; no write, no record', async () => {
    s.editGate = { ok: false, error: 'You do not have permission to edit this inspection.' }
    expect(await updateSAInspectionSP('insp-1', {}, fd({}))).toEqual({ error: 'You do not have permission to edit this inspection.' })
    expect(gateCalls).toEqual([[TABLE, 'insp-1']])
    expect(dbCalls).toEqual([])
    expect(recorded).toHaveLength(0)
  })

  it('returns Not authenticated before the gate when auth.getUser() has no user', async () => {
    s.authUser = null
    expect(await updateSAInspectionSP('insp-1', {}, fd({}))).toEqual({ error: 'Not authenticated.' })
    expect(order).not.toContain('editGate')
  })

  it('a trashed / missing row (gate says Record not found.) is refused and never updated', async () => {
    s.editGate = { ok: false, error: 'Record not found.' }
    expect(await updateSAInspectionSP('insp-1', {}, fd({ rm_mic_concerns: 'x' }))).toEqual({ error: 'Record not found.' })
    expect(dbCalls).toEqual([])
    expect(revalidated).toEqual([])
    expect(recorded).toHaveLength(0)
  })

  it('NO grammar fields: the update always asks for the row back, and one matched row is a plain success', async () => {
    s.updatedRows = [{ id: 'insp-1' }]
    expect(await updateSAInspectionSP('insp-1', {}, fd({ rm_mic_concerns: 'x' }))).toEqual({ success: true })
    expect(dbCalls).toEqual(['update+select(id)'])
    expect(revalidated).toHaveLength(1)
    expect(recorded).toHaveLength(0)
  })

  it('NO grammar fields: a zero-row update is an error, not a silent success (and does not revalidate)', async () => {
    s.updatedRows = []
    expect(await updateSAInspectionSP('insp-1', {}, fd({ rm_mic_concerns: 'x' }))).toEqual({ error: NOTHING_SAVED })
    expect(revalidated).toEqual([])
    expect(recorded).toHaveLength(0)
  })

  it('records against sa_inspections_planet_sports_sp:<id> on a grammar-token update, after the write', async () => {
    const form = fd({
      rm_mic_concerns: ' updated concern ', sa_recommendation: 'updated rec',
      __grammar_token: 'tok-2', __grammar_decisions: '[]',
    })
    expect(await updateSAInspectionSP('insp-1', {}, form)).toEqual({ success: true })
    expect(dbCalls).toEqual(['update+select(id)'])
    expect(order.indexOf('update')).toBeLessThan(order.indexOf('record'))
    expect(recorded[0].opts).toMatchObject({ kind: 'inspection', surface: 'inspection-ps-edit', actor: 'u1' })
    expect(recorded[0].built).toEqual({
      target: { reportRef: 'sa_inspections_planet_sports_sp:insp-1' },
      saved: { rm_mic_concerns: 'updated concern', sa_recommendation: 'updated rec' },
    })
  })

  // MUTATION: drop `rm_mic_concerns` from TRIMMED_FIELDS in lib/ai-grammar/filing-normalise.ts -> red.
  it('persisted-form parity (3b): the UPDATE patch and the recorder `saved` equal persistedForm (trim) for padded / blank text', async () => {
    for (const raw of ['  a b c  ', '\tok naman\n', 'plain', '   ', '', 'ñandú  ', '  line one\nline two  ']) {
      writtenPayloads.length = 0; recorded.length = 0
      const form = await overTheWire(fd({ rm_mic_concerns: raw, sa_recommendation: raw, __grammar_token: 'tok', __grammar_decisions: '[]' }))   // multipart: LF ⇒ CRLF
      expect(await updateSAInspectionSP('insp-1', {}, form)).toEqual({ success: true })
      const want = { rm_mic_concerns: persistedForm('rm_mic_concerns', raw), sa_recommendation: persistedForm('sa_recommendation', raw) }
      expect(writtenPayloads[0]).toMatchObject(want)
      expect((recorded[0].built as { saved: unknown }).saved).toEqual(want)
    }
  })

  it('a zero-row update (RLS / trashed row) returns the error and is never recorded or revalidated', async () => {
    s.updatedRows = []
    const form = fd({ rm_mic_concerns: 'x', __grammar_token: 'tok-3', __grammar_decisions: '[]' })
    expect(await updateSAInspectionSP('insp-1', {}, form)).toEqual({ error: NOTHING_SAVED })
    expect(order).not.toContain('record')
    expect(recorded).toHaveLength(0)
    expect(revalidated).toEqual([])
  })

  it('does not record on an update error', async () => {
    s.updateError = { message: 'db down' }
    const form = fd({ __grammar_token: 'tok-4', __grammar_decisions: '[]' })
    expect(await updateSAInspectionSP('insp-1', {}, form)).toEqual({ error: 'db down' })
    expect(order).not.toContain('record')
  })
})
