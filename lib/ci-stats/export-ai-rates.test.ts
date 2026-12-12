import { describe, it, expect, vi, beforeEach } from 'vitest'

const getCiSaCorrectionRates = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ getCiSaCorrectionRates }))
vi.mock('server-only', () => ({}))

import { attachSaAiRates } from './export-ai-rates'

const row = (sa_id: string | null, name: string) => ({ sa_id, name, filed: 3 })
const RESULT = { by_sa: [row('sa1', 'Ana'), row('sa2', 'Ben'), row(null, 'Ghost')], other: 1 } as never
const RANGE = { from: '2026-09-01', to: '2026-09-30' }
const rows = (r: unknown) => (r as { by_sa: Record<string, unknown>[] }).by_sa

beforeEach(() => { getCiSaCorrectionRates.mockReset() })

// MUTATIONS (each performed once, then reverted): attach even when the action returns no rows -> the denied case red;
// ask for the inclusive `to` as the exclusive bound -> the range case red; key rows by name -> the values case red.
describe('attachSaAiRates (CI JSON export)', () => {
  it('allowed: by_sa rows gain ai_checked / ai_proposed / ai_accepted, null for an SA with no entry; nothing else changes', async () => {
    getCiSaCorrectionRates.mockResolvedValue({ ok: true, data: [{ saId: 'sa1', checked: 10, proposed: 5, accepted: 2 }] })
    const out = await attachSaAiRates(RESULT, RANGE)
    expect(rows(out)[0]).toMatchObject({ sa_id: 'sa1', filed: 3, ai_checked: 10, ai_proposed: 5, ai_accepted: 2 })
    expect(rows(out)[1]).toMatchObject({ sa_id: 'sa2', ai_checked: null, ai_proposed: null, ai_accepted: null })
    expect(rows(out)[2]).toMatchObject({ sa_id: null, ai_proposed: null })
    expect((out as unknown as { other: number }).other).toBe(1)
  })
  it('fetches over the export\'s own range (inclusive to ⇒ exclusive bound)', async () => {
    getCiSaCorrectionRates.mockResolvedValue({ ok: true, data: [] })
    await attachSaAiRates(RESULT, RANGE)
    expect(getCiSaCorrectionRates).toHaveBeenCalledWith({ from: '2026-09-01', toExclusive: '2026-10-01' })
  })
  it('denied / no data ({ ok: true, data: [] }) ⇒ the result comes back untouched: the keys are OMITTED, not blank', async () => {
    getCiSaCorrectionRates.mockResolvedValue({ ok: true, data: [] })
    const out = await attachSaAiRates(RESULT, RANGE)
    expect(out).toBe(RESULT)
    for (const r of rows(out)) expect(Object.keys(r)).not.toContain('ai_proposed')
  })
  it('an action error ⇒ untouched (the export itself never fails on the optional columns)', async () => {
    getCiSaCorrectionRates.mockResolvedValue({ error: "Couldn't load correction rates. Try again." })
    expect(await attachSaAiRates(RESULT, RANGE)).toBe(RESULT)
  })
  it('a range over 400 days or an invalid one ⇒ untouched and the action is not called', async () => {
    expect(await attachSaAiRates(RESULT, { from: '2025-01-01', to: '2026-09-30' })).toBe(RESULT)
    expect(await attachSaAiRates(RESULT, { from: '2026-09-31', to: '2026-10-01' })).toBe(RESULT)
    expect(getCiSaCorrectionRates).not.toHaveBeenCalled()
  })
})
