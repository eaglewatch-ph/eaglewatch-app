import { describe, expect, it } from 'vitest'
import {
  SHOWCASE_THEMES,
  THEME_ORDER,
  isShowcaseThemeKey,
  type ShowcaseThemeKey,
} from './theme'

const HEALTHS = ['green', 'amber', 'red', 'grey'] as const

describe('showcase themes', () => {
  it('registers all three skins in 1/2/3 key order', () => {
    expect(THEME_ORDER).toEqual(['dark', 'light', 'gold'])
    for (const k of THEME_ORDER) {
      expect(SHOWCASE_THEMES[k].key).toBe(k)
    }
  })

  it('every theme has a complete token set', () => {
    for (const k of THEME_ORDER) {
      const t = SHOWCASE_THEMES[k]
      expect(t.styleUrl).toMatch(/^https:\/\/basemaps\.cartocdn\.com\/gl\/.+\/style\.json$/)
      expect(t.shortLabel.length).toBeGreaterThan(0)
      expect(t.pinStroke).toMatch(/^#/)
      for (const h of HEALTHS) {
        expect(t.pin[h]).toMatch(/^#/)
        expect(t.glow[h]).toMatch(/^#/)
      }
      expect(t.dimOpacity).toBeGreaterThan(0)
      expect(t.dimOpacity).toBeLessThan(1)
    }
  })

  it('skins are visually distinct (different basemap or accent)', () => {
    const dark = SHOWCASE_THEMES.dark
    const light = SHOWCASE_THEMES.light
    const gold = SHOWCASE_THEMES.gold
    expect(light.styleUrl).not.toBe(dark.styleUrl)
    expect(gold.chrome.accent).not.toBe(dark.chrome.accent)
    expect(light.chrome.accent).not.toBe(gold.chrome.accent)
  })

  it('isShowcaseThemeKey guards strings', () => {
    expect(isShowcaseThemeKey('gold')).toBe(true)
    expect(isShowcaseThemeKey('neon')).toBe(false)
    expect(isShowcaseThemeKey(null)).toBe(false)
    const k: unknown = 'light'
    if (isShowcaseThemeKey(k)) {
      const typed: ShowcaseThemeKey = k
      expect(typed).toBe('light')
    }
  })
})
