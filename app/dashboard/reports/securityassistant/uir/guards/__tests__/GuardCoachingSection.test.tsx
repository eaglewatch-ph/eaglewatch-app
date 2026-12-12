import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render } from '@testing-library/react'

const getGuardCoaching = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({
  getGuardCoaching: (...a: unknown[]) => getGuardCoaching(...a),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-08' }))

import { GuardCoachingSection } from '../[guardId]/history/GuardCoachingSection'

async function renderSection() {
  return render(await GuardCoachingSection({ guardId: 'g1' }))
}

describe('GuardCoachingSection', () => {
  beforeEach(() => { getGuardCoaching.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => {}) })

  it('calls the action with the guard and the 365-day PHT range', async () => {
    getGuardCoaching.mockResolvedValue({ ok: true, data: { categories: {}, monthlyTrend: [], pairs: [] } })
    await renderSection()
    expect(getGuardCoaching).toHaveBeenCalledWith('g1', { from: '2025-10-09', toExclusive: '2026-10-09' })
  })
  it('a thrown plain Error becomes the muted line, never the message, and does not cost the page', async () => {
    getGuardCoaching.mockRejectedValue(new Error('SUPABASE_SERVICE_ROLE_KEY missing'))
    const { container } = await renderSection()
    expect(container.textContent).toBe("Coaching data couldn't be loaded.")
    expect(container.textContent).not.toMatch(/SUPABASE/)
    expect(console.error).toHaveBeenCalledWith('[uir-history] coaching failed', { error: expect.any(Error) })
  })
  it('a Next redirect / not-found control-flow error is rethrown, not swallowed', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    getGuardCoaching.mockRejectedValue(redirect)
    await expect(GuardCoachingSection({ guardId: 'g1' })).rejects.toBe(redirect)
    const nf = Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' })
    getGuardCoaching.mockRejectedValue(nf)
    await expect(GuardCoachingSection({ guardId: 'g1' })).rejects.toBe(nf)
  })
  it('an action error result is the muted line', async () => {
    getGuardCoaching.mockResolvedValue({ error: 'x' })
    const { container } = await renderSection()
    expect(container.textContent).toBe("Coaching data couldn't be loaded.")
  })
  it('the empty shape (denied / no data) renders nothing', async () => {
    getGuardCoaching.mockResolvedValue({ ok: true, data: { categories: {}, monthlyTrend: [], pairs: [] } })
    const { container } = await renderSection()
    expect(container.firstChild).toBeNull()
  })
})
