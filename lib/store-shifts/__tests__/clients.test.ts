import { describe, it, expect } from 'vitest'
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import { MCDO_CONFIG, PS_CONFIG } from '../clients'

describe('MCDO_CONFIG', () => {
  it('maps NCR to NCR and everything else (Luzon, null) to Region 3', () => {
    // preserves the retired shift-count.ts regionForArea() behavior exactly
    expect(MCDO_CONFIG.regionForArea('NCR')).toBe('NCR')
    expect(MCDO_CONFIG.regionForArea('Luzon')).toBe('Region 3')
    expect(MCDO_CONFIG.regionForArea(null)).toBe('Region 3')
  })

  it('labels Region 3 long-form for print surfaces', () => {
    expect(MCDO_CONFIG.regionLabel?.('Region 3')).toBe('Region 3 (Central Luzon)')
    expect(MCDO_CONFIG.regionLabel?.('NCR')).toBe('NCR')
  })

  it('is windows-only, not day-only, no brand matcher', () => {
    expect(MCDO_CONFIG.basis).toBe('windows-only')
    expect(MCDO_CONFIG.dayOnly).toBe(false)
    expect(MCDO_CONFIG.brandFor).toBeUndefined()
    expect(MCDO_CONFIG.regions).toEqual(['NCR', 'Region 3'])
    expect(MCDO_CONFIG.clientName).toBe(MCDO_CLIENT_NAME)
  })
})

describe('PS_CONFIG', () => {
  it('maps the four PS areas to themselves and anything else to Other', () => {
    for (const a of ['NCR', 'Luzon', 'Visayas', 'Mindanao']) {
      expect(PS_CONFIG.regionForArea(a)).toBe(a)
    }
    expect(PS_CONFIG.regionForArea('Region 3')).toBe('Other')
    expect(PS_CONFIG.regionForArea(null)).toBe('Other')
  })

  it('is day-only with IDOF fallback and the PS brand matcher wired', () => {
    expect(PS_CONFIG.basis).toBe('windows-first-idof-fallback')
    expect(PS_CONFIG.dayOnly).toBe(true)
    expect(PS_CONFIG.regions).toEqual(['NCR', 'Luzon', 'Visayas', 'Mindanao'])
    expect(PS_CONFIG.clientName).toBe('Planet Sports')
    expect(PS_CONFIG.brandFor?.('PS Circuit Makati')).toBe('Planet Sports')
    expect(PS_CONFIG.brandFor?.('Footlocker SM Iloilo')).toBe('Foot Locker')
  })
})
