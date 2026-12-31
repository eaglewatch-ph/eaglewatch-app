// app/dashboard/reports/guard/uir/__tests__/submit-retired-ref.test.ts - part R: EW410 on the INSERT maps to the fixed sentence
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
      select: () => {
        const query = { eq: () => query, maybeSingle: async () => { order.push('probe'); dbCalls.push('probe'); return { data: (s.existingRow as unknown) ?? null } } }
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

function fd(entries: Record<string, string>) {
  const f = new FormData()
  for (const [k, v] of Object.entries(entries)) f.set(k, v)
  return f
}
const REDIRECT = { digest: expect.stringContaining('NEXT_REDIRECT;replace;/dashboard/reports/guard/uir?flash=uir_submitted') }
const minimalFields = { detachment_id: '5d6e7f80-91a2-4b3c-8d4e-5f6a7b8c9d0e', risk_category: 'red', incident_type: 'theft', incident_date: '2026-09-28T10:00', what_text: 'guard seen asleep' }

describe('submitGuardUIR — retired photo reference (EW410)', () => {
  it('returns the fixed "take the photo again" sentence, never the exception text', async () => {
    s.insertError = { code: 'EW410', message: 'storage_ref_retired' }
    const res = await submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-r', photo_urls: JSON.stringify(['photos/uir/x.jpg']) }))
    expect(res).toEqual({ error: 'This photo was removed before the report was saved. Please take the photo again.' })
  })
  it('an unrelated insert error keeps its existing shape', async () => {
    s.insertError = { message: 'db down' }
    expect(await submitGuardUIR({}, fd({ ...minimalFields, client_submission_id: 'csid-r2' }))).toEqual({ error: 'db down' })
  })
})
