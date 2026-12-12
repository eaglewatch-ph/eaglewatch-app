import { describe, it, expect } from 'vitest'
import { findLongDisabledKinds } from '../notification-kind-disabled'

const NOW = new Date('2026-07-22T00:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86400000).toISOString()

describe('findLongDisabledKinds', () => {
  it('flags kinds disabled more than 30 days', () => {
    const items = findLongDisabledKinds([
      { source: 'admin', key: 'a.old', label: 'Old', enabled: false, disabled_at: daysAgo(31) },
      { source: 'admin', key: 'a.recent', label: 'Recent', enabled: false, disabled_at: daysAgo(29) },
      { source: 'admin', key: 'a.on', label: 'On', enabled: true, disabled_at: null },
      { source: 'admin', key: 'a.unknown', label: 'Unknown', enabled: false, disabled_at: null },
    ], NOW)
    expect(items.map(i => i.id)).toEqual(['admin:a.old'])
    expect(items[0].subText).toContain('Disabled since')
  })
})
