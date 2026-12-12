import { describe, it, expect } from 'vitest'
import { purgeCutoffIso, SHARE_TOKEN_PURGE_GRACE_DAYS } from '@/lib/sharing/purge'

describe('purgeCutoffIso', () => {
  it('defaults to 30 days before now', () => {
    expect(SHARE_TOKEN_PURGE_GRACE_DAYS).toBe(30)
    const now = new Date('2026-07-10T00:00:00.000Z')
    expect(purgeCutoffIso(now)).toBe('2026-06-10T00:00:00.000Z')
  })
  it('honors a custom grace window', () => {
    const now = new Date('2026-07-10T00:00:00.000Z')
    expect(purgeCutoffIso(now, 7)).toBe('2026-07-03T00:00:00.000Z')
  })
})
