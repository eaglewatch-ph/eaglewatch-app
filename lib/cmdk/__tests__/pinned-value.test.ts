import { describe, expect, it } from 'vitest'
import { pinnedIdFromValue, pinnedValue } from '../pinned-value'
import { isPinConsumerPath } from '../pin-consumers'

describe('pinnedIdFromValue', () => {
  it('round-trips a pinned row value', () => {
    expect(pinnedIdFromValue(pinnedValue('abc-123'))).toBe('abc-123')
  })
  it('is null for the "+N more" row, a bare prefix, other rows and empty values', () => {
    for (const v of ['pinned-view-all', 'pinned-', 'detachment-abc-Name', 'page-/x-X', '', null, undefined]) {
      expect(pinnedIdFromValue(v)).toBeNull()
    }
  })
})

describe('isPinConsumerPath', () => {
  it('matches exactly the Launchpad home and the detachments list', () => {
    expect(isPinConsumerPath('/dashboard/admin')).toBe(true)
    expect(isPinConsumerPath('/dashboard/admin/')).toBe(true)
    expect(isPinConsumerPath('/dashboard/admin/clients/detachments')).toBe(true)
  })
  it('rejects detail, map and every other page', () => {
    for (const p of [
      '/dashboard/admin/clients/detachments/abc',
      '/dashboard/admin/clients/detachments/map',
      '/dashboard/admin/clients',
      '/dashboard',
      '/',
      '',
      null,
      undefined,
    ]) expect(isPinConsumerPath(p)).toBe(false)
  })
})
