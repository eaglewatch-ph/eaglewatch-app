// __tests__/lib/settings/display-prefs.test.ts
import { describe, it, expect } from 'vitest'
import {
  TABLE_DENSITIES, THEMES, DEFAULT_DISPLAY_PREFS,
  sanitizeTableDensity, sanitizeTheme,
} from '@/lib/settings/display-prefs'

describe('display-prefs sanitizers', () => {
  it('exposes the allowed value sets', () => {
    expect(TABLE_DENSITIES).toEqual(['comfortable', 'compact'])
    expect(THEMES).toEqual(['system', 'light', 'dark'])
  })

  it('sanitizeTableDensity clamps unknown values to comfortable', () => {
    expect(sanitizeTableDensity('compact')).toBe('compact')
    expect(sanitizeTableDensity('comfortable')).toBe('comfortable')
    expect(sanitizeTableDensity('cozy')).toBe('comfortable')
    expect(sanitizeTableDensity(undefined)).toBe('comfortable')
    expect(sanitizeTableDensity(null)).toBe('comfortable')
  })

  it('sanitizeTheme clamps unknown values to system', () => {
    expect(sanitizeTheme('dark')).toBe('dark')
    expect(sanitizeTheme('light')).toBe('light')
    expect(sanitizeTheme('system')).toBe('system')
    expect(sanitizeTheme('solarized')).toBe('system')
    expect(sanitizeTheme(42)).toBe('system')
  })

  it('default prefs are comfortable/system/no-landing/no saved sidebar groups, single-key shortcuts on', () => {
    expect(DEFAULT_DISPLAY_PREFS).toEqual({
      defaultLandingPath: null, tableDensity: 'comfortable', theme: 'system', navOpenGroups: null, pinnedPages: [],
      singleKeyShortcuts: true,
    })
  })
})
