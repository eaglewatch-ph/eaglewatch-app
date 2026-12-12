// app/dashboard/reports/guard/uir/__tests__/resubmit-grammar.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const order: string[] = []
const recorded: Array<{ opts: Record<string, unknown>; built: unknown }> = []
const fromCalls: string[] = []
const selectCols: string[] = []
const patches: Array<Record<string, unknown>> = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'g1' }), requireUser: vi.fn() }))
vi.mock('@/lib/reports/filing-gates', () => ({
  gateGuardUirFiling: vi.fn(),
  gateGuardUirResubmit: vi.fn(async () => {
    order.push('gate')
    return s.gate ?? { ok: true, userId: 'g1', row: { id: 'uir-1', review_status: 'for_revision', submitted_by: 'g1', revision_count: 0 } }
  }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { order.push('rate'); return s.rate ?? { allowed: true } }),
  rateLimitError: vi.fn(() => ({ message: 'slow down' })),
}))
vi.mock('@/lib/datetime/pht', () => ({ phtLocalToIso: (v: string | null) => v || null }))
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingFromForm: vi.fn(async (fd: FormData, opts: { build: () => unknown }) => {
    order.push('record')
    if (!fd.get('__grammar_token')) return
    recorded.push({ opts, built: opts.build() })
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => {
      fromCalls.push(t)
      return {
        update: (patch: Record<string, unknown>) => {
          patches.push(patch)
          const chain = {
            eq: () => chain,
            is: () => chain,
            select: async (cols: string) => {
              order.push('update'); selectCols.push(cols)
              // The UPDATE ... RETURNING row is the authoritative persisted text —
              // deliberately DIFFERENT from the raw FormData value, so this fails
              // if `saved` is ever rebuilt from formData (P2-5).
              return { data: s.updated ?? [{ id: 'uir-1', narrative_rev: 1, who_text: null, what_text: 'The guard was seen sleeping (server value).', where_text: null, why_text: null, how_text: null, actions_taken: null }], error: s.updateError ?? null }
            },
          }
          return chain
        },
      }
    },
  }),
}))

beforeEach(() => {
  for (const k of Object.keys(s)) delete s[k]
  order.length = 0; recorded.length = 0; fromCalls.length = 0; selectCols.length = 0; patches.length = 0
})

import { resubmitGuardUIR } from '../actions'
import { persistedForm } from '@/lib/ai-grammar/filing-normalise'
import { overTheWire } from '@/lib/ai-grammar/__tests__/multipart-wire'

function fd(entries: Record<string, string>) {
  const f = new FormData()
  for (const [k, v] of Object.entries(entries)) f.set(k, v)
  return f
}
const base = { risk_category: 'red', incident_type: 'theft', __narrative_rev: '0', what_text: 'a stale client-side value', __base_what_text: 'original text' }
const withGrammar = { ...base, __grammar_token: 'tok-1', __grammar_decisions: '[]' }

describe('resubmitGuardUIR — recorder wiring (P2-5 / P2-11)', () => {
  it('records the UPDATE...RETURNING row, never the raw FormData value', async () => {
    const res = await resubmitGuardUIR('uir-1', {}, fd(withGrammar))
    expect(res.success).toBe(true)
    expect(recorded).toHaveLength(1)
    expect(recorded[0].opts).toMatchObject({ kind: 'uir', surface: 'uir-resubmit', actor: 'g1' })
    expect(recorded[0].built).toEqual({
      target: { reportId: 'uir-1', narrativeRev: 1 },
      saved: { who_text: null, what_text: 'The guard was seen sleeping (server value).', where_text: null, why_text: null, how_text: null, actions_taken: null },
    })
  })

  it('NO grammar fields: identical DB calls (one update), build never runs, same result', async () => {
    const res = await resubmitGuardUIR('uir-1', {}, fd(base))
    expect(res).toMatchObject({ success: true, narrativeRev: 1 })
    expect(fromCalls).toEqual(['guard_uirs'])
    expect(selectCols).toHaveLength(1)
    expect(recorded).toHaveLength(0)
  })

  it('with grammar fields: no extra DB work versus a plain submit (target comes from RETURNING)', async () => {
    await resubmitGuardUIR('uir-1', {}, fd(withGrammar))
    expect(fromCalls).toEqual(['guard_uirs'])
    expect(selectCols).toHaveLength(1)
  })

  it('keeps the order: rate limit -> ownership gate -> update -> record', async () => {
    await resubmitGuardUIR('uir-1', {}, fd(withGrammar))
    expect(order).toEqual(['rate', 'gate', 'update', 'record'])
  })

  it('rate-limit denial: the gate is never reached, nothing written or recorded', async () => {
    s.rate = { allowed: false }
    expect(await resubmitGuardUIR('uir-1', {}, fd(withGrammar))).toEqual({ message: 'slow down' })
    expect(order).toEqual(['rate'])
  })

  it('gate denial is returned verbatim, nothing written or recorded', async () => {
    s.gate = { ok: false, error: 'UIR not found or not yours.' }
    expect(await resubmitGuardUIR('uir-1', {}, fd(withGrammar))).toEqual({ error: 'UIR not found or not yours.' })
    expect(order).toEqual(['rate', 'gate'])
    expect(recorded).toHaveLength(0)
  })

  it('does not record when the update fails', async () => {
    s.updateError = { message: 'db down' }
    expect(await resubmitGuardUIR('uir-1', {}, fd(withGrammar))).toEqual({ error: 'db down' })
    expect(order).not.toContain('record')
  })
})

describe('resubmitGuardUIR — filing-step persisted-form parity (3b)', () => {
  // MUTATION: add `what_text` to TRIMMED_FIELDS in lib/ai-grammar/filing-normalise.ts (or change what the action stores) -> red.
  it('the UPDATE writes persistedForm(field, raw) for a changed field', async () => {
    for (const raw of ['  padded  ', 'plain', 'line one\nline two  ', 'ñandú  ', '']) {
      patches.length = 0
      await resubmitGuardUIR('uir-1', {}, await overTheWire(fd({ ...base, what_text: raw, __base_what_text: 'something else entirely' })))   // multipart: LF ⇒ CRLF
      expect(patches[0].what_text).toBe(persistedForm('what_text', raw))
    }
  })
})
