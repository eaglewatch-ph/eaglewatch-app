import { describe, it, expect } from 'vitest'
import { emailableKindsForRows } from '@/lib/notifications/emailable-kinds'

describe('emailableKindsForRows', () => {
  it('keeps only kinds whose registry channels include email and are enabled', async () => {
    const resolve = async (k: string) => ({
      request_materialized: { enabled: true, channels: ['in_app', 'email'] },
      request_auto_returned: { enabled: true, channels: ['in_app'] },
    }[k] ?? { enabled: false, channels: [] as string[] })
    const set = await emailableKindsForRows(['request_materialized', 'request_auto_returned'], resolve)
    expect([...set]).toEqual(['request_materialized'])
  })
  it('drops disabled kinds even if email is a channel', async () => {
    const resolve = async () => ({ enabled: false, channels: ['in_app', 'email'] })
    const set = await emailableKindsForRows(['request_materialized'], resolve)
    expect(set.size).toBe(0)
  })
})
