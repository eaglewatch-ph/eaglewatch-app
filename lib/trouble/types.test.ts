import { describe, it, expect } from 'vitest'
import {
  TROUBLE_CATEGORIES, CATEGORY_LABELS, CATEGORY_COLORS,
  CATEGORY_SECTION, CATEGORY_WEIGHTS_DEFAULT,
} from './types'

describe('trouble category constants', () => {
  it('every category has a label, color, section, and default weight', () => {
    for (const c of TROUBLE_CATEGORIES) {
      expect(CATEGORY_LABELS[c]).toBeTruthy()
      expect(CATEGORY_COLORS[c]).toMatch(/^#[0-9a-f]{6}$/i)
      expect(['deployment', 'manhour', 'discipline']).toContain(CATEGORY_SECTION[c])
      expect(CATEGORY_WEIGHTS_DEFAULT[c]).toBeGreaterThan(0)
    }
  })
  it('orders the AWOL family last and in lifecycle order', () => {
    expect(TROUBLE_CATEGORIES).toEqual([
      'critical', 'biometric', 'discipline',
      'awol_unverified', 'awol', 'awol_notice_sent',
    ])
  })
  it('labels match the owner-approved names', () => {
    expect(CATEGORY_LABELS.critical).toBe('Critical Incident')
    expect(CATEGORY_LABELS.biometric).toBe('Biometrics Violation')
    expect(CATEGORY_LABELS.discipline).toBe('Discipline Case')
    expect(CATEGORY_LABELS.awol_unverified).toBe('AWOL Unverified')
    expect(CATEGORY_LABELS.awol).toBe('AWOL')
    expect(CATEGORY_LABELS.awol_notice_sent).toBe('AWOL Notice Sent')
  })
})
