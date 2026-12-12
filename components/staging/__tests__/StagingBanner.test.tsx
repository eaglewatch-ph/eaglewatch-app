import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

vi.mock('server-only', () => ({}))
vi.mock('next/server', () => ({ connection: async () => {} }))
const readSetting = vi.hoisted(() => vi.fn())
const adminTouched = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    adminTouched()
    return { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: readSetting }) }) }) }
  },
}))

import { StagingBanner } from '../StagingBanner'

const stagingEnv = () => { vi.stubEnv('APP_ENV', 'staging'); vi.stubEnv('VERCEL_TARGET_ENV', 'staging') }
const bannerText = async () => {
  const { container } = render(await StagingBanner())
  return container.textContent
}

beforeEach(() => { readSetting.mockReset(); adminTouched.mockReset() })
afterEach(() => { vi.unstubAllEnvs() })

describe('StagingBanner', () => {
  it('renders nothing off staging and never reads the database', async () => {
    // Catches: a live user seeing a STAGING banner, or live paying an extra read per render.
    expect(await bannerText()).toBe('')
    expect(adminTouched).not.toHaveBeenCalled()
  })

  it('under staging says plainly it is a test copy, when it was refreshed and that nothing is sent', async () => {
    stagingEnv()
    readSetting.mockResolvedValue({ data: { value: '2026-12-09T03:00:00Z' }, error: null })
    expect(await bannerText()).toBe('STAGING — test copy of live data · refreshed Dec 9, 2026, 11:00 AM · nothing here is sent to anyone')
  })

  it('shows the PHT day, not the UTC day, across the date boundary (16:30Z is 00:30 the next day)', async () => {
    // Catches: the refresh time shown a day early because the instant was cut at the UTC date.
    stagingEnv()
    readSetting.mockResolvedValue({ data: { value: '2026-12-09T16:30:00Z' }, error: null })
    expect(await bannerText()).toContain('refreshed Dec 10, 2026, 12:30 AM')
  })

  it('a read error (or a value that is not a date) shows "unknown" instead of failing the page', async () => {
    // Catches: a failed settings read taking down every page of the staging site.
    stagingEnv()
    readSetting.mockResolvedValue({ data: null, error: { code: '500' } })
    expect(await bannerText()).toContain('refreshed: unknown')
    readSetting.mockRejectedValue(new Error('network'))
    expect(await bannerText()).toContain('refreshed: unknown')
  })
})
