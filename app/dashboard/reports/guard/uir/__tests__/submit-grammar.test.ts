// app/dashboard/reports/guard/uir/__tests__/submit-grammar.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const order: string[] = []
const dbCalls: string[] = []
const recorded: Array<{ opts: Record<string, unknown>; built: unknown }> = []
const insertedPayloads: Array<Record<string, unknown>> = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))
vi.mock('@/lib/reports/filing-gates', () => ({
  gateGuardUirFiling: vi.fn(async () => { order.push('gate'); return s.gate ?? { ok: true, userId: 'u1', employeeId: 'g1' } }),
  gateGuardUirResubmit: vi.fn(),
}))
// submitGuardUIR still calls requireUser() directly (identity before the probe).
vi.mock('@/lib/auth', () => ({
  requireUser: vi.fn(async () => ({ id: 'u1', email: 'u1@example.test' })),
  getAuthUser: vi.fn(),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { order.push('rate'); return s.rate ?? { allowed: true } }),
  rateLimitError: vi.fn(() => ({ message: 'slow down' })),
}))
// Mirrors the real recordFilingFromForm contract: absent fields => build never runs.
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingFromForm: vi.fn(async (fd: FormData, opts: { build: () => unknown }) => {
    order.push('record')
    if (!fd.get('__grammar_token')) return
    recorded.push({ opts, built: opts.build() })
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      // The id probe, and (after a clash) the re-read of it. A row carrying submitted_by is hidden from a query filtering on someone else.
      select: () => {
        const filters: Record<string, unknown> = {}
        const query = {
          eq: (col: string, val: unknown) => { filters[col] = val; return query },
          maybeSingle: async () => {
            const step = order.includes('insert') ? 'reread' : 'probe'
            order.push(step); dbCalls.push(step)
            const failure = step === 'reread' ? s.rereadError : s.probeError
            if (failure) return { data: null, error: failure }
            const row = ((step === 'reread' ? s.rowAfterInsert : undefined) ?? s.existingRow ?? null) as { submitted_by?: string } | null
            const hidden = row?.submitted_by && filters.submitted_by && row.submitted_by !== filters.submitted_by
            return { data: hidden ? null : row, error: null }
          },
        }
        return query
      },
      insert: (payload: Record<string, unknown>) => {
        insertedPayloads.push(payload)
        const result = { data: null, error: s.insertError ?? null }
        return {
          select: (cols: string) => ({ single: async () => { order.push('insert'); dbCalls.push(`insert+select(${cols})`); return { data: s.inserted ?? { id: 'uir-1' }, error: s.insertError ?? null } } }),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => { order.push('insert'); dbCalls.push('insert'); return Promise.resolve(result).then(res, rej) },
        }
      },
    }),
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
  }),
}))

beforeEach(() => {
  for (const k of Object.keys(s)) delete s[k]
  order.length = 0; dbCalls.length = 0; recorded.length = 0; insertedPayloads.length = 0
})

import { submitGuardUIR } from '../actions'
import { persistedForm } from '@/lib/ai-grammar/filing-normalise'
import { UIR_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'
import { overTheWire } from '@/lib/ai-grammar/__tests__/multipart-wire'

function fd(entries: Record<string, string>) {
  const f = new FormData()
  for (const [k, v] of Object.entries(entries)) f.set(k, v)
  return f
}
const REDIRECT = { digest: expect.stringContaining('NEXT_REDIRECT;replace;/dashboard/reports/guard/uir?flash=uir_submitted') }
const minimalFields = { detachment_id: '5d6e7f80-91a2-4b3c-8d4e-5f6a7b8c9d0e', risk_category: 'red', incident_type: 'theft', incident_date: '2026-09-28T10:00', what_text: 'guard seen asleep' }

describe('submitGuardUIR — gate + recorder wiring', () => {
  it('denies exactly as gateGuardUirFiling says, before the rate limit, writing and recording nothing', async () => {
    s.gate = { ok: false, error: 'No Guard record is linked to your account.' }
    const res = await submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-9' }))
    expect(res).toEqual({ error: 'No Guard record is linked to your account.' })
    expect(order).toEqual(expect.arrayContaining(['probe', 'gate']))
    expect(order).not.toContain('rate')
    expect(dbCalls).not.toContain('insert')
    expect(recorded).toHaveLength(0)
  })

  // #2096: a failed employees read is "could not verify" — retryAfter must reach the replay handler (it keeps the queued UIR only then).
  it('an UNVERIFIED gate hands retryAfter back (retryable), writing and recording nothing', async () => {
    s.gate = { ok: false, reason: 'unverified', error: 'Could not verify your access right now. Please try again.', retryAfter: 30 }
    const res = await submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-9' }))
    expect(res).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(order).not.toContain('rate')
    expect(dbCalls).not.toContain('insert')
    expect(recorded).toHaveLength(0)
  })

  it('an UNVERIFIED gate does not undo an already-filed replay (the landed report stays a success)', async () => {
    s.gate = { ok: false, reason: 'unverified', error: 'Could not verify your access right now. Please try again.', retryAfter: 30 }
    s.existingRow = { id: 'uir-1' }
    await expect(submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-1' }))).rejects.toMatchObject(REDIRECT)
    expect(order).not.toContain('insert')
  })

  // failure caught: an unreadable probe read as "not filed", so a permanent gate denial failed a queued report that was already saved
  it('a failed probe is retryable, even when the gate would deny for good', async () => {
    s.probeError = { message: 'db down' }
    s.gate = { ok: false, error: 'No Guard record is linked to your account.' }
    const res = await submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-1' }))
    expect(res).toEqual({ error: 'Could not confirm whether this report was already saved. Please try again.', retryAfter: 30 })
    expect(order).not.toContain('rate')
    expect(dbCalls).not.toContain('insert')
    expect(recorded).toHaveLength(0)
  })

  it('both reads start, then rate limit -> insert -> record in order', async () => {
    await expect(submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-1' }))).rejects.toMatchObject(REDIRECT)
    expect(order.slice(0, 2).sort()).toEqual(['gate', 'probe'])
    expect(order.slice(2)).toEqual(['rate', 'insert', 'record'])
  })

  it('rate-limit denial message is unchanged and nothing is written or recorded', async () => {
    s.rate = { allowed: false }
    const res = await submitGuardUIR({}, fd(minimalFields))
    expect(res).toEqual({ message: 'slow down' })
    expect(dbCalls).toEqual([])
    expect(recorded).toHaveLength(0)
  })

  it('NO grammar fields: one plain insert (no RETURNING), build never runs, same redirect', async () => {
    await expect(submitGuardUIR({}, fd(minimalFields))).rejects.toMatchObject(REDIRECT)
    expect(dbCalls).toEqual(['insert'])
    expect(recorded).toHaveLength(0)
    expect(insertedPayloads).toHaveLength(1)
    expect(insertedPayloads[0]).toMatchObject({ guard_id: 'g1', submitted_by: 'u1', what_text: 'guard seen asleep' })
  })

  it('files at the posted detachment and sends no store_id, whatever home store the guard row carries', async () => {
    // failure caught: a stale employees.store_id (home-store link pointing at another site, #2666) put the report under the wrong store/client
    s.gate = { ok: true, userId: 'u1', employeeId: 'g1', storeId: 'home-store-elsewhere' }
    const post = '5d6e7f80-91a2-4b3c-8d4e-5f6a7b8c9d0e'
    await expect(submitGuardUIR({}, fd({ ...minimalFields, detachment_id: post }))).rejects.toMatchObject(REDIRECT)
    expect(insertedPayloads[0].detachment_id).toBe(post)
    expect(insertedPayloads[0].store_id ?? null).toBeNull()
  })

  it.each([['missing', undefined], ['empty', ''], ['malformed', 'not-a-uuid']])('a %s post is refused with a plain message and nothing is uploaded or inserted', async (_n, post) => {
    // failure caught: with store_id gone, a report filed with no post has no source for client_id and lands invisible to client-scoped review (#2666)
    const fields: Record<string, string> = { ...minimalFields }
    delete fields.detachment_id
    if (post !== undefined) fields.detachment_id = post
    const res = await submitGuardUIR({}, fd(fields))
    expect(res).toEqual({ error: 'Please pick your post.' })
    expect(dbCalls).toEqual([])
    expect(insertedPayloads).toHaveLength(0)
  })

  // Roving posts (McDo): the guard's store pick rides the insert as `mcdo_store_id`. Whether it is on the post's list is the database's call (BEFORE INSERT
  // trigger), never a refusal here.
  it('a picked store is inserted as mcdo_store_id', async () => {
    // failure caught: the pick lost between the form and the row, so every roving report lands as "store not picked"
    const pick = '0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'
    await expect(submitGuardUIR({}, fd({ ...minimalFields, mcdo_store_id: pick }))).rejects.toMatchObject(REDIRECT)
    expect(insertedPayloads[0].mcdo_store_id).toBe(pick)
  })

  it('a malformed or empty store value is dropped and the report still files', async () => {
    // failure caught: a garbage value 22P02-failing a guard's report
    await expect(submitGuardUIR({}, fd({ ...minimalFields, mcdo_store_id: 'not-a-uuid' }))).rejects.toMatchObject(REDIRECT)
    expect(insertedPayloads[0].mcdo_store_id).toBeNull()
    insertedPayloads.length = 0
    await expect(submitGuardUIR({}, fd({ ...minimalFields, mcdo_store_id: '' }))).rejects.toMatchObject(REDIRECT)
    expect(insertedPayloads[0].mcdo_store_id).toBeNull()
  })

  it('with grammar fields: records the inserted id, rev 0, and the values the insert wrote', async () => {
    s.inserted = { id: 'uir-99' }
    const form = fd({ ...minimalFields, who_text: 'Guard A', __grammar_token: 'tok-1', __grammar_decisions: '[]' })
    await expect(submitGuardUIR({}, form)).rejects.toMatchObject(REDIRECT)
    expect(dbCalls).toEqual(['insert+select(id)'])
    expect(recorded).toHaveLength(1)
    expect(recorded[0].opts).toMatchObject({ kind: 'uir', surface: 'uir-submit', actor: 'u1' })
    expect(recorded[0].built).toEqual({
      target: { reportId: 'uir-99', narrativeRev: 0 },
      saved: { who_text: 'Guard A', what_text: 'guard seen asleep', where_text: null, why_text: null, how_text: null, actions_taken: null },
    })
    for (const [k, v] of Object.entries((recorded[0].built as { saved: Record<string, unknown> }).saved)) {
      expect(insertedPayloads[0][k]).toBe(v)
    }
  })

  it('records only AFTER the write succeeds (insert precedes record)', async () => {
    const form = fd({ ...minimalFields, __grammar_token: 'tok-1', __grammar_decisions: '[]' })
    await expect(submitGuardUIR({}, form)).rejects.toMatchObject(REDIRECT)
    expect(order.indexOf('insert')).toBeGreaterThan(-1)
    expect(order.indexOf('insert')).toBeLessThan(order.indexOf('record'))
  })

  it('does not record on an insert error', async () => {
    s.insertError = { message: 'db down' }
    const form = fd({ ...minimalFields, __grammar_token: 'tok-1', __grammar_decisions: '[]' })
    expect(await submitGuardUIR({}, form)).toEqual({ error: 'db down' })
    expect(order).not.toContain('record')
    expect(recorded).toHaveLength(0)
  })

  it('does not record on a racing-replay duplicate (23505 redirect)', async () => {
    s.insertError = { message: 'duplicate key value violates unique constraint "guard_uirs_client_submission_id_key"', code: '23505' }
    s.rowAfterInsert = { id: 'uir-1', submitted_by: 'u1' }
    const form = fd({ ...minimalFields, client_submission_id: 'csid-1', __grammar_token: 'tok-1', __grammar_decisions: '[]' })
    await expect(submitGuardUIR({}, form)).rejects.toMatchObject(REDIRECT)
    expect(order).not.toContain('record')
  })

  // failure caught: a form ID held by another person's report (visible to this account) read as "already filed", so nothing was saved and the draft was dropped
  it("a client_submission_id held by someone else's report is an error, never a success", async () => {
    s.insertError = { message: 'duplicate key value violates unique constraint "guard_uirs_client_submission_id_key"', code: '23505' }
    s.existingRow = { id: 'uir-2', submitted_by: 'u2' }
    const res = await submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-1' }))
    expect(res).toEqual({ error: 'This report could not be saved because its form ID is already used by another filing. Open a new report form and file it again.' })
    expect(order).not.toContain('record')
  })

  // failure caught: an unreadable re-read answered as success (the report may be missing) or as permanent (a queued report that did land is shown failed)
  it('a clash whose re-read fails is retryable, never a success', async () => {
    s.insertError = { message: 'duplicate key value violates unique constraint "guard_uirs_client_submission_id_key"', code: '23505' }
    s.rereadError = { message: 'db down' }
    const res = await submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-1' }))
    expect(res).toEqual({ error: 'Could not confirm whether this report was already saved. Please try again.', retryAfter: 30 })
    expect(order).not.toContain('record')
  })

  // failure caught: a clash on any other unique index (#723, a colliding uir_ref) read as "already filed", so the guard saw success and nothing was saved
  it('a 23505 on another index says the report was not saved, without the database text', async () => {
    s.insertError = { message: 'duplicate key value violates unique constraint "guard_uirs_uir_ref_key"', code: '23505' }
    const res = await submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-1' }))
    expect(res).toEqual({ error: 'Your report was not saved. Please try again.' })
    expect(order).not.toContain('record')
  })

  it('P2-8: a replay of an already-filed client_submission_id succeeds even when the gate would now deny', async () => {
    s.gate = { ok: false, error: 'No Guard record is linked to your account.' }
    s.existingRow = { id: 'uir-1' }
    const form = fd({ ...minimalFields, client_submission_id: 'csid-1' })
    await expect(submitGuardUIR({}, form)).rejects.toMatchObject(REDIRECT)
    expect(order).toEqual(expect.arrayContaining(['probe', 'gate']))
    expect(order).not.toContain('rate')
    expect(order).not.toContain('insert')
  })

  // 3b persisted-form parity: the client sends and decides in persistedForm(); the action must persist the same,
  // so the recorder derives keep/use instead of "superseded". UIR: blank => null, whitespace kept.
  it('persisted-form parity: the insert and the recorder `saved` equal persistedForm(field, raw) for padded, blank, whitespace-only and multi-line text', async () => {
    for (const raw of ['  padded  ', ' ', '', 'plain', 'line one\nline two  ', 'ñandú  ']) {
      insertedPayloads.length = 0; recorded.length = 0
      const narrative = Object.fromEntries(UIR_NARRATIVE_FIELDS.map((f) => [f, raw]))
      // through the multipart encoding the browser applies: a multi-line value reaches the action as CRLF
      const form = await overTheWire(fd({ ...minimalFields, ...narrative, __grammar_token: 'tok', __grammar_decisions: '[]' }))
      await expect(submitGuardUIR({}, form)).rejects.toMatchObject(REDIRECT)
      const saved = (recorded[0].built as { saved: Record<string, string | null> }).saved
      for (const f of UIR_NARRATIVE_FIELDS) {
        expect(saved[f]).toBe(persistedForm(f, raw))
        expect(insertedPayloads[0][f]).toBe(persistedForm(f, raw))
      }
    }
  })
})

describe('submitGuardUIR — filed_at', () => {
  it('passes a valid ISO filed_at to the insert (normalised) and omits an invalid one', async () => {
    await expect(submitGuardUIR({}, fd({ ...minimalFields, filed_at: '2026-11-13T09:00:00+08:00' }))).rejects.toEqual(REDIRECT)
    expect(insertedPayloads.at(-1)?.filed_at).toBe('2026-11-13T01:00:00.000Z')
    for (const bad of ['yesterday', '2026-11-13T09:00', '']) {
      insertedPayloads.length = 0
      await expect(submitGuardUIR({}, fd({ ...minimalFields, filed_at: bad }))).rejects.toEqual(REDIRECT)
      expect(insertedPayloads[0]).not.toHaveProperty('filed_at')
    }
    insertedPayloads.length = 0
    await expect(submitGuardUIR({}, fd(minimalFields))).rejects.toEqual(REDIRECT)
    expect(insertedPayloads[0]).not.toHaveProperty('filed_at')
  })
})
