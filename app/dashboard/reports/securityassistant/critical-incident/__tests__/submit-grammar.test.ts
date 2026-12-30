// app/dashboard/reports/securityassistant/critical-incident/__tests__/submit-grammar.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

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
  gateCiFiling: vi.fn(async () => { order.push('gate'); return s.gate ?? { ok: true, userId: 'u1', employeeId: 'sa1' } }),
}))
// requireUser is still called directly by the action (identity before the probe).
vi.mock('@/lib/auth', () => ({
  requireUser: vi.fn(async () => ({ id: 'u1', email: 'u1@example.test' })),
  requireSaOrAdmin: vi.fn(), getAdminContext: vi.fn(),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { order.push('rate'); return s.rate ?? { allowed: true } }),
  rateLimitError: vi.fn((r: { retryAfter: number }) => ({ error: 'rate_limit_exceeded', message: 'slow down', retryAfter: r.retryAfter })),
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
      select: () => ({ eq: () => ({ maybeSingle: async () => { order.push('probe'); dbCalls.push('probe'); return { data: (s.existingRow as unknown) ?? null } } }) }),
      insert: (payload: Record<string, unknown>) => {
        insertedPayloads.push(payload)
        const result = { data: null, error: s.insertError ?? null }
        return {
          select: (cols: string) => ({ single: async () => { order.push('insert'); dbCalls.push(`insert+select(${cols})`); return { data: s.inserted ?? { id: 'ci-1' }, error: s.insertError ?? null } } }),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => { order.push('insert'); dbCalls.push('insert'); return Promise.resolve(result).then(res, rej) },
        }
      },
    }),
  }),
}))

beforeEach(() => {
  for (const k of Object.keys(s)) delete s[k]
  order.length = 0; dbCalls.length = 0; recorded.length = 0; insertedPayloads.length = 0
})

import { submitSACriticalIncident } from '../actions'
import { persistedForm } from '@/lib/ai-grammar/filing-normalise'
import { CI_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'
import { overTheWire } from '@/lib/ai-grammar/__tests__/multipart-wire'

function fd(entries: Record<string, string>) {
  const f = new FormData()
  for (const [k, v] of Object.entries(entries)) f.set(k, v)
  return f
}
const REDIRECT = { digest: expect.stringContaining('NEXT_REDIRECT;replace;/dashboard/reports/securityassistant/critical-incident?flash=critical_incident_submitted') }

const minimalFields = {
  risk_category: 'red', incident_date: '2026-09-28T10:00', time_spent_mins: '10',
  what_text: 'guard seen asleep',
}

describe('submitSACriticalIncident — gate + recorder wiring', () => {
  it('denies exactly as gateCiFiling says, before the rate limit and without recording', async () => {
    s.gate = { ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' }
    const res = await submitSACriticalIncident({}, fd({ ...minimalFields, client_submission_id: 'csid-9' }))
    expect(res).toEqual({ error: 'No employee record linked to your account. Ask an admin to link your account.' })
    expect(order).toEqual(expect.arrayContaining(['probe', 'gate']))
    expect(order).not.toContain('rate')
    expect(dbCalls).not.toContain('insert')
  })

  it('a failed profile read returns retryAfter (transient for the offline replay), even when the probe finds the report', async () => {
    s.gate = { ok: false, error: 'Could not verify your access. Try again.', retryAfter: 5, reason: 'unverified' }
    s.existingRow = { id: 'ci-0' }
    const res = await submitSACriticalIncident({}, fd({ ...minimalFields, client_submission_id: 'csid-8' }))
    expect(res).toEqual({ error: 'Could not verify your access. Try again.', retryAfter: 5 })
    expect(order).not.toContain('rate')
    expect(dbCalls).not.toContain('insert')
  })

  it('both reads start, then rate limit -> insert -> record in order', async () => {
    await expect(submitSACriticalIncident({}, fd({ ...minimalFields, client_submission_id: 'csid-1' }))).rejects.toMatchObject(REDIRECT)
    expect(order.slice(0, 2).sort()).toEqual(['gate', 'probe'])
    expect(order.slice(2)).toEqual(['rate', 'insert', 'record'])
  })

  // Catches: a queued critical incident failing for good at the hourly cap (the refusal carried neither code nor deadline), so the rest of the backlog is not held.
  it('rate-limit denial keeps the readable message and adds the code and deadline; nothing is written or recorded', async () => {
    s.rate = { allowed: false, retryAfter: 1800 }
    const res = await submitSACriticalIncident({}, fd(minimalFields))
    expect(res).toEqual({ error: 'slow down', code: 'rate_limit_exceeded', retryAfter: 1800 })
    expect(dbCalls).toEqual([])
    expect(recorded).toHaveLength(0)
  })

  it('NO grammar fields: one plain insert (no RETURNING), build never runs, same redirect', async () => {
    await expect(submitSACriticalIncident({}, fd(minimalFields))).rejects.toMatchObject(REDIRECT)
    expect(dbCalls).toEqual(['insert'])
    expect(recorded).toHaveLength(0)
    expect(insertedPayloads).toHaveLength(1)
    expect(insertedPayloads[0]).toMatchObject({ sa_id: 'sa1', submitted_by: 'u1', what_text: 'guard seen asleep', time_spent_mins: 10 })
  })

  it('with grammar fields: records the inserted row id, rev 0, and the values the insert wrote', async () => {
    s.inserted = { id: 'ci-42' }
    const form = fd({
      ...minimalFields, who_text: 'Guard A',
      __grammar_token: 'tok-1', __grammar_decisions: '[]',
    })
    await expect(submitSACriticalIncident({}, form)).rejects.toMatchObject(REDIRECT)
    expect(dbCalls).toEqual(['insert+select(id)'])
    expect(recorded).toHaveLength(1)
    expect(recorded[0].opts).toMatchObject({ kind: 'ci', surface: 'ci-submit', actor: 'u1' })
    expect(recorded[0].built).toEqual({
      target: { reportId: 'ci-42', narrativeRev: 0 },
      saved: {
        who_text: 'Guard A', what_text: 'guard seen asleep', when_text: null, where_text: null, why_text: null,
        how_text: null, investigation_result: null, actions_taken: null, recommendation: null,
      },
    })
    // saved mirrors the stored payload exactly.
    for (const [k, v] of Object.entries((recorded[0].built as { saved: Record<string, unknown> }).saved)) {
      expect(insertedPayloads[0][k]).toBe(v)
    }
  })

  it('records only AFTER the write succeeds (insert precedes record)', async () => {
    const form = fd({ ...minimalFields, __grammar_token: 'tok-1', __grammar_decisions: '[]' })
    await expect(submitSACriticalIncident({}, form)).rejects.toMatchObject(REDIRECT)
    expect(order.indexOf('insert')).toBeGreaterThan(-1)
    expect(order.indexOf('insert')).toBeLessThan(order.indexOf('record'))
  })

  it('does not record on an insert error', async () => {
    s.insertError = { message: 'db down' }
    const form = fd({ ...minimalFields, __grammar_token: 'tok-1', __grammar_decisions: '[]' })
    const res = await submitSACriticalIncident({}, form)
    expect(res).toEqual({ error: 'db down' })
    expect(order).not.toContain('record')
    expect(recorded).toHaveLength(0)
  })

  it('P2-8: a replay of an already-filed client_submission_id succeeds even when the gate would now deny', async () => {
    s.gate = { ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' }
    s.existingRow = { id: 'ci-1' }
    const form = fd({ ...minimalFields, client_submission_id: 'csid-1' })
    await expect(submitSACriticalIncident({}, form)).rejects.toMatchObject(REDIRECT)
    // both reads started; the gate RESULT is ignored on a replay
    expect(order).toEqual(expect.arrayContaining(['probe', 'gate']))
    expect(order).not.toContain('rate')
    expect(order).not.toContain('insert')
  })

  // 3b persisted-form parity: the client sends and decides in persistedForm(); the action must persist the same,
  // so the recorder derives keep/use instead of "superseded". CI: blank => null, whitespace kept.
  it('persisted-form parity: the insert and the recorder `saved` equal persistedForm(field, raw) for padded, blank, whitespace-only and multi-line text', async () => {
    for (const raw of ['  padded  ', ' ', '', 'plain', 'line one\nline two  ', 'ñandú  ']) {
      insertedPayloads.length = 0; recorded.length = 0
      const narrative = Object.fromEntries(CI_NARRATIVE_FIELDS.map((f) => [f, raw]))
      // through the multipart encoding the browser applies: a multi-line value reaches the action as CRLF
      const form = await overTheWire(fd({ ...minimalFields, ...narrative, __grammar_token: 'tok', __grammar_decisions: '[]' }))
      await expect(submitSACriticalIncident({}, form)).rejects.toMatchObject(REDIRECT)
      const saved = (recorded[0].built as { saved: Record<string, string | null> }).saved
      for (const f of CI_NARRATIVE_FIELDS) {
        expect(saved[f]).toBe(persistedForm(f, raw))
        expect(insertedPayloads[0][f]).toBe(persistedForm(f, raw))
      }
    }
  })
})

describe('submitSACriticalIncident: the files a filing may name', () => {
  const SA = '11111111-1111-4111-8111-111111111111'
  const OTHER = '33333333-3333-4333-8333-333333333333'
  afterEach(() => { vi.unstubAllEnvs() })

  // Failure caught: another person's stored file, or a full link outside this project's own storage, is saved on a new incident.
  it('refuses a file uploaded by someone else or linked on another host and inserts nothing; the filer\'s own is inserted', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://demo.supabase.co')
    const { requireUser } = await import('@/lib/auth')
    vi.mocked(requireUser).mockResolvedValue({ id: SA } as never)
    const named = (owner: string) => fd({ ...minimalFields, photo_urls: JSON.stringify([`incidents/${owner}/a.jpg`]) })
    expect(await submitSACriticalIncident({}, named(OTHER))).toEqual({ error: expect.stringContaining('could not be accepted') })
    const elsewhere = `https://elsewhere.example.test/storage/v1/object/public/photos/incidents/${SA}/a.jpg`
    expect(await submitSACriticalIncident({}, fd({ ...minimalFields, photo_urls: JSON.stringify([elsewhere]) })))
      .toEqual({ error: expect.stringContaining('could not be accepted') })
    expect(insertedPayloads).toEqual([])
    await expect(submitSACriticalIncident({}, named(SA))).rejects.toMatchObject(REDIRECT)
    expect(insertedPayloads).toHaveLength(1)
  })
})
