import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ reviews: [] as unknown[], throws: false, profiles: [] as unknown[], namesError: null as unknown, namesThrow: false, loadReviews: vi.fn() }))
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({
  loadDayReviewsForDmc: async (...a: unknown[]) => { h.loadReviews(...a); if (h.throws) throw new Error('read failed'); return h.reviews },
}))

import { loadPrintReviewers, loadReviewerLines, reviewersViewProp } from '@/lib/sa-payroll/day-reviewers'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

const row = (workDate: string, reviewedBy: string, reviewedAt: string) => ({ dmcId: 'd1', workDate, reviewedBy, reviewedAt, dayFingerprint: 'x', dayFingerprintVersion: 1 })
// A fake service-role client: only the profiles name read (.from('profiles').select().in()) is used here (day reviews are mocked above).
const admin = {
  from: () => ({ select: () => ({ in: async () => { if (h.namesThrow) throw new Error('names fetch failed'); return { data: h.namesError ? null : h.profiles, error: h.namesError } } }) }),
} as never
let errorSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  h.reviews = []; h.throws = false; h.namesError = null; h.namesThrow = false
  h.profiles = [{ id: 'a', full_name: 'Ana' }, { id: 'b', full_name: 'Ben' }]
  h.loadReviews.mockClear()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errorSpy.mockRestore())

describe('loadReviewerLines', () => {
  it('groups ticks by day with names, ordered by time', async () => {
    h.reviews = [row('2026-11-03', 'b', '2026-11-04T03:00:00Z'), row('2026-11-03', 'a', '2026-11-04T01:00:00Z'), row('2026-11-04', 'a', '2026-11-04T02:00:00Z')]
    const r = await loadReviewerLines(admin, 'd1', { approverId: null })
    expect(r.ok && r.byDate.get('2026-11-03')!.map((l) => l.name)).toEqual(['Ana', 'Ben'])
    expect(r.ok && r.byDate.get('2026-11-04')!.map((l) => l.name)).toEqual(['Ana'])
  })
  it('puts the approver first for an approved DMC', async () => {
    h.reviews = [row('2026-11-03', 'a', '2026-11-04T01:00:00Z'), row('2026-11-03', 'b', '2026-11-04T03:00:00Z')]
    const r = await loadReviewerLines(admin, 'd1', { approverId: 'b' })
    expect(r.ok && r.byDate.get('2026-11-03')!.map((l) => l.name)).toEqual(['Ben', 'Ana'])
  })
  it('a reviewer without a readable name is labelled, not dropped', async () => {
    h.reviews = [row('2026-11-03', 'zz', '2026-11-04T01:00:00Z')]
    const r = await loadReviewerLines(admin, 'd1', { approverId: null })
    expect(r.ok && r.byDate.get('2026-11-03')![0].name).toBe('Reviewer')
  })
  it('a failed read is {ok:false}, not an empty map, and is logged with a constant message + the record id only', async () => {
    h.throws = true
    expect(await loadReviewerLines(admin, 'd1', { approverId: null })).toEqual({ ok: false })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    const [msg, ctx] = errorSpy.mock.calls[0] as [string, Record<string, unknown>]
    expect(msg).toBe('[sa-payroll print] day reviews read failed')
    expect(Object.keys(ctx).sort()).toEqual(['error', 'recordId'])
    expect(ctx.recordId).toBe('d1')
  })
  it('a failed names read is {ok:false} (never everyone labelled "Reviewer") and is logged', async () => {
    h.reviews = [row('2026-11-03', 'a', '2026-11-04T01:00:00Z')]
    h.namesError = { message: 'names boom' }
    expect(await loadReviewerLines(admin, 'd1', { approverId: null })).toEqual({ ok: false })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy.mock.calls[0][0]).toBe('[sa-payroll print] reviewer names read failed')
  })
  it('a THROWN names read is {ok:false} too', async () => {
    h.reviews = [row('2026-11-03', 'a', '2026-11-04T01:00:00Z')]
    h.namesThrow = true
    expect(await loadReviewerLines(admin, 'd1', { approverId: null })).toEqual({ ok: false })
    expect(errorSpy).toHaveBeenCalledTimes(1)
  })
  it('names fall back first/last name, then email, then "Reviewer"', async () => {
    h.reviews = [row('2026-11-03', 'a', '2026-11-04T01:00:00Z'), row('2026-11-03', 'b', '2026-11-04T02:00:00Z'), row('2026-11-03', 'c', '2026-11-04T03:00:00Z'), row('2026-11-03', 'd', '2026-11-04T04:00:00Z')]
    h.profiles = [{ id: 'a', full_name: '  ', first_name: 'Ana', last_name: 'Reyes' }, { id: 'b', email: 'b@example.test' }, { id: 'c' }]
    const r = await loadReviewerLines(admin, 'd1', { approverId: null })
    expect(r.ok && r.byDate.get('2026-11-03')!.map((l) => l.name)).toEqual(['Ana Reyes', 'b@example.test', 'Reviewer', 'Reviewer'])
  })
})
describe('loadPrintReviewers', () => {
  it('a non-elevated viewer gets nothing and the reviews are never read', async () => {
    expect(await loadPrintReviewers({ elevated: false, admin, dmcId: 'd1', approverId: null })).toEqual({ shown: false })
    expect(h.loadReviews).not.toHaveBeenCalled()
  })
  it('an elevated viewer without the service role sees "unavailable"', async () => {
    expect(await loadPrintReviewers({ elevated: true, admin: null, dmcId: 'd1', approverId: null })).toEqual({ shown: true, ok: false })
  })
  it('an elevated viewer gets name + formatted time per day', async () => {
    h.reviews = [row('2026-11-03', 'a', '2026-11-04T01:00:00Z')]
    const r = await loadPrintReviewers({ elevated: true, admin, dmcId: 'd1', approverId: null })
    expect(r).toEqual({ shown: true, ok: true, byDate: { '2026-11-03': [{ name: 'Ana', time: formatPhtDateTime('2026-11-04T01:00:00Z', 'medium') }] } })
  })
  it('a failed read is shown as unavailable', async () => {
    h.throws = true
    expect(await loadPrintReviewers({ elevated: true, admin, dmcId: 'd1', approverId: null })).toEqual({ shown: true, ok: false })
  })
})
describe('reviewersViewProp', () => {
  it('maps hidden / unavailable / ok to undefined / null / the record', () => {
    expect(reviewersViewProp({ shown: false })).toBeUndefined()
    expect(reviewersViewProp({ shown: true, ok: false })).toBeNull()
    expect(reviewersViewProp({ shown: true, ok: true, byDate: { d: [] } })).toEqual({ d: [] })
  })
})
