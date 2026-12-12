import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const paused = vi.hoisted(() => vi.fn())
vi.mock('server-only', () => ({}))
vi.mock('../email-pause', () => ({ isEmailGloballyPaused: paused }))

import { emailDeliveryAvailable } from '../email'

describe('emailDeliveryAvailable', () => {
  beforeEach(() => {
    paused.mockReset()
    paused.mockResolvedValue(false)
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 'k')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('true when the flag is on, the key is set and email is not paused', async () => {
    expect(await emailDeliveryAvailable()).toBe(true)
  })
  it('false when only the feature flag is off', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    expect(await emailDeliveryAvailable()).toBe(false)
  })
  it('false when only the provider key is missing', async () => {
    vi.stubEnv('RESEND_API_KEY', '')
    expect(await emailDeliveryAvailable()).toBe(false)
  })
  it('false when only the global pause is on', async () => {
    paused.mockResolvedValue(true)
    expect(await emailDeliveryAvailable()).toBe(false)
  })
})
