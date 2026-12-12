import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const recorded: unknown[] = []
const order: string[] = []
const dbCalls: string[] = []

vi.mock('@/lib/reports/filing-gates', () => ({
  gateDarSupervisor: vi.fn(async () => {
    order.push('gate')
    return s.gate ?? { ok: true, access: { userId: 'u1', employeeId: 'e1', role: 'supervisor' } }
  }),
}))
vi.mock('@/lib/dtr-scope', () => ({
  periodLockState: vi.fn(async () => { order.push('period'); return s.lock ?? (s.closed ? 'closed' : 'open') }),
  periodLockMessage: (st: string) => (st === 'closed' ? 'Payroll period is closed. Ask an admin to reopen it.' : st === 'unknown' ? "Couldn't check the payroll period — try again." : null),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { order.push('rate'); return s.rateOk === false ? { allowed: false } : { allowed: true } }),
  rateLimitError: vi.fn(() => ({ message: 'slow down' })),
}))
vi.mock('@/lib/dar/submit-core', async () => {
  const actual = await vi.importActual<typeof import('@/lib/dar/submit-core')>('@/lib/dar/submit-core')
  return {
    performDarSubmit: vi.fn(async () => (s.submitResult ?? {
      ok: true, rows: [{ post_id: 'p1', shift: 'DS' }], signedAt: '2026-09-28T10:00:00Z', isLate: false,
    })),
    resolveEmployeeId: vi.fn(async () => 'e1'),
    // the REAL builder (C9) — never a fixed-return fake
    buildDarGrammarSaved: actual.buildDarGrammarSaved,
  }
})
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingBestEffort: vi.fn(async (input: unknown) => { recorded.push(input) }),
  darRef: (d: string, w: string) => `dar:${d}:${w}`,
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: async () => {
            dbCalls.push(table)
            if (s.handoverReadThrows) throw new Error('handover read transport error')
            return { data: (s.handoverRows as unknown[]) ?? [], error: (s.handoverErr as { message: string } | null) ?? null }
          },
        }),
      }),
    }),
  }),
}))

beforeEach(() => {
  for (const k of Object.keys(s)) delete s[k]
  recorded.length = 0; order.length = 0; dbCalls.length = 0
})

import { submitDarForDate } from '../submit-actions'

const U1 = '11111111-1111-4111-8111-111111111111'
const input = {
  detachmentId: 'd1', workDate: '2026-09-28',
  rows: [
    { post_id: 'p1', shift: 'DS' as const, notes: 'walang tao', unmanned_reason: 'no guard', guard_id: null },
    { post_id: 'p2', shift: 'NS' as const, notes: 'not written', unmanned_reason: null, guard_id: 'g1' },
  ],
}

describe('submitDarForDate — recorder wiring', () => {
  it('records written entries (only rows the write returned) merged with the current handover notes', async () => {
    s.handoverRows = [{ shift: 'DS', notes: 'accepted suggestion text' }]
    await submitDarForDate(input as never, { token: 'tok-1', decisions: [{ checkId: U1, finalText: 'walang tao' }] })
    expect(recorded).toEqual([{
      kind: 'dar', surface: 'dar-supervisor', actor: 'u1', token: 'tok-1',
      target: { reportRef: 'dar:d1:2026-09-28' },
      saved: {
        'entry_notes:p1:DS': 'walang tao',
        'unmanned_reason:p1:DS': 'no guard',
        'handover_notes:DS': 'accepted suggestion text',
      },
      decisions: [{ checkId: U1, finalText: 'walang tao' }],
    }])
  })

  it('records what the write stored, not client text (post-normalisation: unmanned_reason cleared on a manned row)', async () => {
    const manned = { ...input, rows: [{ post_id: 'p1', shift: 'DS' as const, notes: 'ok', unmanned_reason: 'stale', guard_id: 'g1' }] }
    await submitDarForDate(manned as never, { token: 't', decisions: [] })
    expect((recorded[0] as { saved: Record<string, unknown> }).saved).toMatchObject({
      'entry_notes:p1:DS': 'ok', 'unmanned_reason:p1:DS': null,
    })
  })

  it('does not record when no grammar token is passed, and makes no handover read', async () => {
    const res = await submitDarForDate(input as never)
    expect(recorded).toHaveLength(0)
    expect(dbCalls).toHaveLength(0)
    expect(res).toMatchObject({ ok: true })
  })

  it('does not record when performDarSubmit fails', async () => {
    s.submitResult = { ok: false, error: 'db down' }
    const res = await submitDarForDate(input as never, { token: 'tok-1', decisions: [] })
    expect(res).toEqual({ error: 'db down' })
    expect(recorded).toHaveLength(0)
  })

  it('skips the recorder (without failing the save) when the handover read-back errors', async () => {
    s.handoverErr = { message: 'read failed' }
    const res = await submitDarForDate(input as never, { token: 'tok-err', decisions: [] })
    expect((res as { error?: string }).error).toBeUndefined()
    expect(res).toMatchObject({ ok: true })
    expect(recorded).toHaveLength(0)
  })

  it('skips the recorder (without failing the save) when the handover read-back throws', async () => {
    s.handoverReadThrows = true
    const res = await submitDarForDate(input as never, { token: 'tok-throw', decisions: [] })
    expect((res as { error?: string }).error).toBeUndefined()
    expect(res).toMatchObject({ ok: true })
    expect(recorded).toHaveLength(0)
  })

  it('keeps the original denial order: gate, then period lock, then rate limit', async () => {
    await submitDarForDate(input as never)
    expect(order).toEqual(['gate', 'period', 'rate'])
  })

  it('period closed still refuses with the original message after the gate', async () => {
    s.closed = true
    const res = await submitDarForDate(input as never, { token: 't', decisions: [] })
    expect(res).toEqual({ error: 'Payroll period is closed for this date.' })
    expect(order).toEqual(['gate', 'period'])
    expect(recorded).toHaveLength(0)
  })

  it('an unreadable period lock refuses (fails CLOSED) with the try-again wording, before the rate limit', async () => {
    s.lock = 'unknown'
    const res = await submitDarForDate(input as never, { token: 't', decisions: [] })
    expect(res).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(order).toEqual(['gate', 'period'])
    expect(recorded).toHaveLength(0)
  })
})
