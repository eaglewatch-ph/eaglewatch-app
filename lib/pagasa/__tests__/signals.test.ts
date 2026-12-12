import { describe, it, expect } from 'vitest'
import { buildSignalsByProvince } from '../signals'

describe('buildSignalsByProvince', () => {
  it('keys by normalized province with max-signal-wins', () => {
    const m = buildSignalsByProvince([
      { province: 'Albay', level: 2 },
      { province: 'Albay', level: 3 },
      { province: 'Province of Sorsogon', level: 1 },
    ])
    expect(m.get('albay')).toBe(3)
    expect(m.get('sorsogon')).toBe(1)
  })

  it('collapses NCR variants to one Metro Manila key', () => {
    const m = buildSignalsByProvince([
      { province: 'Metro Manila', level: 2 },
      { province: 'NCR', level: 4 },
    ])
    expect(m.get('metro manila')).toBe(4)
    expect(m.size).toBe(1)
  })

  it('returns an empty map for no signals', () => {
    expect(buildSignalsByProvince([]).size).toBe(0)
  })

  // The live failure that prompted this: PAGASA describes the area sub-provincially,
  // so an exact-name match missed Cagayan entirely (only tiny Batanes shaded).
  it('matches a province named inside PAGASA sub-provincial free text', () => {
    const m = buildSignalsByProvince([
      { province: 'the northeastern portion of Cagayan (Gonzaga, Santa Ana) including the eastern portion of Babuyan Islands (Babuyan Is., Didicas Is., Camiguin Is.,)', level: 1 },
    ])
    expect(m.get('cagayan')).toBe(1)
    // The "Camiguin Is." inside the parenthetical must NOT shade Camiguin PROVINCE (Mindanao).
    expect(m.has('camiguin')).toBe(false)
  })

  it('prefers the longer sibling province (Eastern Samar wins over Samar)', () => {
    const m = buildSignalsByProvince([{ province: 'Eastern Samar', level: 3 }])
    expect(m.get('eastern samar')).toBe(3)
    expect(m.has('samar')).toBe(false)
  })

  it('matches a clean multi-word province without bleeding to its siblings', () => {
    const m = buildSignalsByProvince([{ province: 'Davao Oriental', level: 2 }])
    expect(m.get('davao oriental')).toBe(2)
    expect(m.has('davao del sur')).toBe(false)
  })
})
