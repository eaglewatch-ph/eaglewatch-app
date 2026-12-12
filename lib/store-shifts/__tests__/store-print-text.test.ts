import { describe, it, expect } from 'vitest'
import { mcdoStoreFlags, psStoreFlags, storePrintText, type StorePrintOptions } from '../store-print-text'
import type { StoreRollup } from '../manpower-rollup'

function store(over: Partial<StoreRollup> = {}): StoreRollup {
  return {
    id: 's1', name: 'McDo Store 126', city: null, region: 'NCR', area: null, saRefs: [],
    franchiseOwner: null, relieverRatio: null, brand: null, basis: 'window',
    dayHours: null, nightHours: null, dayWindow: null, nightWindow: null,
    windowState: { day: 'blank', night: 'blank' },
    hasDayPostIdof: false, hasNightPostIdof: false, authDayToday: 0, authNightToday: 0,
    dayDrift: false, nightDrift: false, netRelieverDs: 0, netRelieverNs: 0, netRelieverTotal: 0,
    authManHoursDay: 0, authManHoursNight: 0, slotsTotal: 0, slotsFilled: 0, vacancies: 0, guards: [],
    ...over,
  }
}

const MCDO: StorePrintOptions = { fmtNum: (n) => n.toFixed(1), flags: mcdoStoreFlags }
const PS: StorePrintOptions = { fmtNum: String, flags: psStoreFlags, basisLabel: (b) => ({ window: 'Window', idof: 'IDOF', none: 'No data' })[b] }

describe('store flags — one list for the badges and the paper', () => {
  it('McDo: drift, vacancy, reliever ratio in badge order', () => {
    expect(mcdoStoreFlags(store({ nightDrift: true, slotsTotal: 3, slotsFilled: 2, relieverRatio: '4:1' })))
      .toEqual(['drift', 'vacancy', '4:1'])
    expect(mcdoStoreFlags(store())).toEqual([])
  })
  it('McDo does not call a store with no slots a vacancy', () => {
    expect(mcdoStoreFlags(store({ slotsTotal: 0, slotsFilled: 0 }))).toEqual([])
  })
  it('PS: no data, hours drift, vacancy', () => {
    expect(psStoreFlags(store({ basis: 'none', dayDrift: true, slotsTotal: 2, slotsFilled: 1 })))
      .toEqual(['no data', 'hours drift', 'vacancy'])
  })
})

describe('storePrintText', () => {
  it('puts the city under the store name, as on screen', () => {
    expect(storePrintText('store', store({ city: 'Quezon City' }), MCDO)).toBe('McDo Store 126\nQuezon City')
    expect(storePrintText('store', store(), MCDO)).toBe('McDo Store 126')
  })
  it('lists EVERY guard with their number — no "+2" on paper', () => {
    const s = store({ guards: [{ name: 'Diba, Pugudi B.', phone: '09000005205' }, { name: 'Cruz, Ana', phone: null }] })
    expect(storePrintText('guard', s, PS)).toBe('Diba, Pugudi B. 09000005205\nCruz, Ana')
    expect(storePrintText('guard', store(), PS)).toBe('—')
  })
  it('formats shifts, SAs, coverage and authorized posts', () => {
    const s = store({
      dayHours: 12, dayWindow: '06:00-18:00', nightHours: null,
      saRefs: [{ name: 'Voguno, Sekami A.', employeeId: null }, { name: 'Zugu Guse, Radipu V.', employeeId: null }] as StoreRollup['saRefs'],
      slotsTotal: 3, slotsFilled: 2, authDayToday: 2, authNightToday: 1,
    })
    expect(storePrintText('day', s, MCDO)).toBe('12h 06:00-18:00')
    expect(storePrintText('night', s, MCDO)).toBe('—')
    expect(storePrintText('sa', s, MCDO)).toBe('Voguno, Sekami A., Zugu Guse, Radipu V.')
    expect(storePrintText('coverage', s, MCDO)).toBe('2/3')
    expect(storePrintText('coverage', store(), MCDO)).toBe('—')
    expect(storePrintText('authorized', s, PS)).toBe('3')
  })
  it('uses the report-specific number format, basis label and flag rules', () => {
    expect(storePrintText('relievers', store({ netRelieverTotal: 1.25 }), MCDO)).toBe('1.3')
    expect(storePrintText('relievers', store({ netRelieverTotal: 1.25 }), PS)).toBe('1.25')
    expect(storePrintText('basis', store({ basis: 'none' }), PS)).toBe('No data')
    expect(storePrintText('flags', store({ basis: 'none' }), PS)).toBe('no data')
    expect(storePrintText('flags', store({ basis: 'none' }), MCDO)).toBe('—')
  })
  it('reads brand "Other" for an unbranded store and region for both region/area ids', () => {
    expect(storePrintText('brand', store(), PS)).toBe('Other')
    expect(storePrintText('area', store({ region: 'Visayas' }), PS)).toBe('Visayas')
    expect(storePrintText('region', store({ region: 'Region 3' }), MCDO)).toBe('Region 3')
  })
})
