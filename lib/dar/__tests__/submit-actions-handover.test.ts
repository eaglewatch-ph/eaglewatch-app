import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const order: string[] = []
const writes: Array<Record<string, unknown>> = []
vi.mock('@/lib/reports/filing-gates', () => ({
  gateDarSupervisor: vi.fn(async () => { order.push('gate'); if (s.gateThrows) throw s.gateThrows; return { ok: true, access: { userId: 'u1', employeeId: 'e1', role: 'supervisor' } } }),
}))
vi.mock('@/lib/dtr-scope', () => ({
  periodLockState: vi.fn(async () => { order.push('period'); return s.lock ?? (s.closed ? 'closed' : 'open') }),
  periodLockMessage: (st: string) => (st === 'closed' ? 'Payroll period is closed. Ask an admin to reopen it.' : st === 'unknown' ? "Couldn't check the payroll period — try again." : null),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => { order.push('rate'); return { allowed: s.rateOk !== false } }), rateLimitError: vi.fn(() => ({ message: 'slow down' })) }))
vi.mock('@/lib/dar/submit-core', () => ({
  performDarSubmit: vi.fn(async () => { order.push('submit-core'); if (s.submitThrows) throw s.submitThrows; return s.submitResult ?? { ok: true, rows: [], signedAt: '2026-10-01T10:00:00Z', isLate: false } }),
  resolveEmployeeId: vi.fn(async () => 'e1'),
  buildDarGrammarSaved: vi.fn(() => ({})),
}))
vi.mock('@/lib/dar/handover-write', () => ({
  writeHandoverNote: vi.fn(async (a: Record<string, unknown>) => {
    order.push(`write:${a.shift}`); writes.push(a)
    if (s.throwShift === a.shift) throw new Error('transport')
    return (s.writeResults as Record<string, unknown> | undefined)?.[a.shift as string] ?? { ok: true }
  }),
}))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingBestEffort: vi.fn(async () => { order.push('record') }),
  darRef: (d: string, w: string) => `dar:${d}:${w}`,
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(() => { if (s.revalidateThrows) throw s.revalidateThrows }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ eq: async () => ({ data: [], error: null }) }) }) }) }),
}))
beforeEach(() => { for (const k of Object.keys(s)) delete s[k]; order.length = 0; writes.length = 0 })

import { submitDarForDate } from '../submit-actions'

const input = { detachmentId: 'd1', workDate: '2026-10-01', rows: [] }
const W = [{ shift: 'DS' as const, notes: 'The shift went well.', expectedNotes: 'maayos ang shift' }]
const G = { token: 'tok', decisions: [] }

describe('submitDarForDate — handoverWrites (accepted handover suggestions ride INSIDE the submit)', () => {
  // MUTATION: run the writes BEFORE performDarSubmit again (the old order) -> the order assertions go red.
  it('writes the accepted note conditionally AFTER the gates/limits and the successful submit, BEFORE the recorder read-back', async () => {
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(writes).toEqual([expect.objectContaining({ shift: 'DS', notes: 'The shift went well.', expectedNotes: 'maayos ang shift', detachmentId: 'd1', workDate: '2026-10-01' })])
    expect(order.indexOf('rate')).toBeLessThan(order.indexOf('submit-core'))
    expect(order.indexOf('submit-core')).toBeLessThan(order.indexOf('write:DS'))
    expect(order.indexOf('write:DS')).toBeLessThan(order.indexOf('record'))
    expect(res).toMatchObject({ ok: true, handoverResults: { DS: 'applied' } })
  })
  // MUTATION: honour handoverWrites without the grammar parameter (drop the `if (grammar)`) -> red.
  it('without the grammar parameter the writes are IGNORED (they only ever travel with a filing)', async () => {
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never)
    expect(writes).toHaveLength(0)
    expect(res).not.toHaveProperty('handoverResults')
  })
  // MUTATION: drop the try/catch around writeHandoverNote -> the thrown write rejects into the outer catch, the submit never runs, red.
  it('maps superseded / error / thrown results, never fails the save, and still runs the submit', async () => {
    s.writeResults = { DS: { error: 'Handover note changed since the check — not applied', superseded: true }, NS: { error: 'db down' } }
    s.throwShift = undefined
    const res = await submitDarForDate({ ...input, handoverWrites: [...W, { shift: 'NS', notes: 'n', expectedNotes: 'm' }] } as never, G)
    expect(res).toMatchObject({ ok: true, handoverResults: { DS: 'superseded', NS: 'error' } })
    expect(order).toContain('submit-core')
    order.length = 0
    s.throwShift = 'DS'
    const res2 = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(res2).toMatchObject({ ok: true, handoverResults: { DS: 'error' } })
    expect(order).toContain('submit-core')
  })
  // MUTATION: move the write loop back above performDarSubmit -> the note is written for a report the database refused, red.
  it('a submit the database REFUSES (guard already counted by another site) writes NO handover note and reports no handoverResults', async () => {
    s.submitResult = { ok: false, error: "Sefose is already on the signed DAR for Ayala North Exchange. The office has been told." }
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(writes).toHaveLength(0)
    expect(res).toEqual({ error: expect.stringContaining('already on the signed DAR') })
    expect(res).not.toHaveProperty('handoverResults')
  })
  it('ignores malformed entries: more than two, bad shift, duplicate shift, non-string or oversized text', async () => {
    const bad = [
      { shift: 'XX', notes: 'a', expectedNotes: 'b' }, { shift: 'DS', notes: 5, expectedNotes: 'b' },
      { shift: 'NS', notes: 'x'.repeat(20_001), expectedNotes: 'b' }, ...W, { ...W[0], notes: 'dup' },
    ]
    await submitDarForDate({ ...input, handoverWrites: bad } as never, G)
    expect(writes.map((w) => w.shift)).toEqual(['DS'])
    expect(writes[0].notes).toBe('The shift went well.')
  })
  it('no handoverWrites => the response and the order of calls are exactly what they were before', async () => {
    const res = await submitDarForDate(input as never, G)
    expect(order.filter((x) => x.startsWith('write'))).toEqual([])
    expect(res).not.toHaveProperty('handoverResults')
  })
  // MUTATION: declare handoverResults/withResults INSIDE the try (so the outer catch cannot see them) -> red.
  it('a write succeeds and THEN a later step throws: the response still reports `applied` (the panel adopts the stored wording)', async () => {
    s.revalidateThrows = new Error('transport')
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(res).toEqual({ error: 'transport', handoverResults: { DS: 'applied' } })
  })
  it('performDarSubmit rejects: no handover write was attempted, so nothing is reported', async () => {
    s.submitThrows = new Error('transport')
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(writes).toHaveLength(0)
    expect(res).toEqual({ error: 'transport' })
  })
  // MUTATION: remove the NEXT_REDIRECT rethrow in the outer catch -> red.
  it('a NEXT_REDIRECT thrown after a write is still rethrown, never swallowed', async () => {
    s.revalidateThrows = Object.assign(new Error('redirect'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    await expect(submitDarForDate({ ...input, handoverWrites: W } as never, G)).rejects.toThrow('redirect')
    expect(writes).toHaveLength(1)
  })
  // MUTATION: move the write loop above the gate / period / rate checks -> the three denial tests below go red.
  it('DENIED scope (the gate throws): NO handover write, no submit, no handoverResults', async () => {
    s.gateThrows = new Error('Forbidden: not your detachment')
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(writes).toHaveLength(0)
    expect(order).not.toContain('submit-core')
    expect(res).toMatchObject({ error: expect.stringContaining('Forbidden') })
    expect(res).not.toHaveProperty('handoverResults')
  })
  it('CLOSED payroll period (non-admin): NO handover write, no submit', async () => {
    s.closed = true
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(res).toEqual({ error: 'Payroll period is closed for this date.' })
    expect(writes).toHaveLength(0)
    expect(order).not.toContain('submit-core')
  })
  it('UNKNOWN payroll period lock (non-admin, lookup failed): fails closed — NO handover write, no submit', async () => {
    s.lock = 'unknown'
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(res).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(writes).toHaveLength(0)
    expect(order).not.toContain('submit-core')
  })
  it('EXHAUSTED submit limit: NO handover write, no submit', async () => {
    s.rateOk = false
    const res = await submitDarForDate({ ...input, handoverWrites: W } as never, G)
    expect(res).toEqual({ error: 'slow down' })
    expect(writes).toHaveLength(0)
    expect(order).not.toContain('submit-core')
  })
})
