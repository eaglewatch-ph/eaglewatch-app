import { describe, it, expect } from 'vitest'
import { normalizeShareTab, isShareKind, SHARE_TABS, SHARE_KIND_UI } from '@/app/dashboard/admin/reports/share-links/config'

describe('normalizeShareTab', () => {
  it('passes through the four valid tabs', () => {
    expect(normalizeShareTab('uir')).toBe('uir')
    expect(normalizeShareTab('ci')).toBe('ci')
    expect(normalizeShareTab('inspection')).toBe('inspection')
    expect(normalizeShareTab('settings')).toBe('settings')
  })
  it('defaults unknown / missing / array to uir', () => {
    expect(normalizeShareTab(undefined)).toBe('uir')
    expect(normalizeShareTab('bogus')).toBe('uir')
    expect(normalizeShareTab(['ci', 'uir'])).toBe('ci') // first element honored
    expect(normalizeShareTab([])).toBe('uir')
  })
})

describe('isShareKind', () => {
  it('is true for data kinds, false for settings', () => {
    expect(isShareKind('uir')).toBe(true)
    expect(isShareKind('ci')).toBe(true)
    expect(isShareKind('inspection')).toBe(true)
    expect(isShareKind('settings')).toBe(false)
  })
})

describe('SHARE config integrity', () => {
  it('has 4 tabs and a UI entry per data kind', () => {
    expect(SHARE_TABS.map((t) => t.key)).toEqual(['uir', 'ci', 'inspection', 'settings'])
    expect(SHARE_KIND_UI.inspection.showKind).toBe(true)
    expect(SHARE_KIND_UI.uir.showKind).toBe(false)
    expect(SHARE_KIND_UI.ci.showKind).toBe(false)
  })
})
