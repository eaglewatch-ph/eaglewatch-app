import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'

const getSaCoaching = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ getSaCoaching }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-15' }))

import { SaCoachingSection } from '../SaCoachingSection'

const SA = '3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b11'
const EMPTY = { categories: {}, monthlyTrend: [], pairs: [] }
const FULL = { categories: { grammar: 3 }, monthlyTrend: [{ month: '2026-09', checked: 3, proposed: 1 }], pairs: [] }
const MUTED = "Coaching data couldn't be loaded."
const mount = async () => render(await SaCoachingSection({ saId: SA }))

beforeEach(() => { vi.clearAllMocks() })
afterEach(cleanup)

// MUTATIONS (each performed once, then reverted): drop the `!res.ok` check -> the transport-error case red;
// render the card for an empty result (drop isEmptyCoaching in the card) -> the empty / denied cases red;
// swallow control-flow errors (drop the isNextControlFlowError rethrow) -> the redirect case red.
describe('SaCoachingSection', () => {
  it('asks for this SA over the coaching range (12 months to today, PHT)', async () => {
    getSaCoaching.mockResolvedValue({ ok: true, data: FULL })
    await mount()
    expect(getSaCoaching).toHaveBeenCalledTimes(1)
    expect(getSaCoaching).toHaveBeenCalledWith(SA, expect.objectContaining({ from: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), toExclusive: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }))
  })
  it('data ⇒ the coaching card with the SA wording', async () => {
    getSaCoaching.mockResolvedValue({ ok: true, data: FULL })
    const { container } = await mount()
    expect(container.querySelector('#ai-coaching')).not.toBeNull()
    expect(container.textContent).toContain("this SA's Critical Incidents")
  })
  it('an empty result (no data, or denied: the same shape) renders nothing', async () => {
    getSaCoaching.mockResolvedValue({ ok: true, data: EMPTY })
    const { container } = await mount()
    expect(container.firstChild).toBeNull()
  })
  it('a transport error { error } ⇒ exactly one muted line', async () => {
    getSaCoaching.mockResolvedValue({ error: "Couldn't load coaching data. Try again." })
    const { container } = await mount()
    const ps = container.querySelectorAll('p')
    expect(ps).toHaveLength(1)
    expect(ps[0].textContent).toBe(MUTED)
    expect(container.querySelector('#ai-coaching')).toBeNull()
  })
  it('a thrown error ⇒ the same muted line, console.error called, the error text not leaked', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    getSaCoaching.mockRejectedValue(new Error('secret db detail'))
    const { container } = await mount()
    expect(container.querySelectorAll('p')).toHaveLength(1)
    expect(container.textContent).toBe(MUTED)
    expect(container.textContent).not.toContain('secret')
    expect(spy).toHaveBeenCalledWith('[ci-stats] SA coaching failed', { error: expect.any(Error) })
    spy.mockRestore()
  })
  it.each([
    ['NEXT_REDIRECT;replace;/login;307;'],
    ['NEXT_HTTP_ERROR_FALLBACK;404'],
  ])('a control-flow error (%s) is rethrown, never swallowed', async (digest) => {
    getSaCoaching.mockRejectedValue(Object.assign(new Error('ctl'), { digest }))
    await expect(SaCoachingSection({ saId: SA })).rejects.toMatchObject({ digest })
  })
})
