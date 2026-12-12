import { describe, expect, it } from 'vitest'
import {
  dueByMonthDescription, dueByMonthKeys, dueByMonthParam, parseDueByMonthView,
} from './due-by-month-view'
import { DOC201_GRID_KEYS, DOC201_MEDICAL_KEYS } from '@/lib/doc201/expiry'

describe('parseDueByMonthView', () => {
  it('absent, legacy med and junk all land on clinic (NOT the shared parser default of all)', () => {
    expect(parseDueByMonthView(undefined)).toBe('clinic')
    expect(parseDueByMonthView('')).toBe('clinic')
    expect(parseDueByMonthView('med')).toBe('clinic')
    expect(parseDueByMonthView('nonsense')).toBe('clinic')
    expect(parseDueByMonthView('ALL')).toBe('clinic')
  })

  it('cal=all and every other chip id select that chip', () => {
    expect(parseDueByMonthView('all')).toBe('all')
    expect(parseDueByMonthView('lesc')).toBe('lesc')
    expect(parseDueByMonthView('clearances')).toBe('clearances')
    expect(parseDueByMonthView('clinic')).toBe('clinic')
    expect(parseDueByMonthView('neuro')).toBe('neuro')
    expect(parseDueByMonthView('drug')).toBe('drug')
  })
})

describe('dueByMonthParam / dueByMonthKeys / description', () => {
  it('clinic clears the param, every other chip writes its id', () => {
    expect(dueByMonthParam('clinic')).toBeNull()
    expect(dueByMonthParam('all')).toBe('all')
    expect(dueByMonthParam('drug')).toBe('drug')
  })

  it('keys: clinic = APE + Chest PA, all = the whole grid, others = their own', () => {
    expect(dueByMonthKeys('clinic')).toEqual(DOC201_MEDICAL_KEYS)
    expect(dueByMonthKeys('all')).toEqual(DOC201_GRID_KEYS)
    expect(dueByMonthKeys('lesc')).toEqual(['lesc'])
    expect(dueByMonthKeys('clearances')).toEqual(['nbi_clearance', 'police_clearance', 'barangay_clearance'])
  })

  it('keeps the clinic-planning sentence and names the documents for the others', () => {
    expect(dueByMonthDescription('clinic')).toMatch(/plan clinic batches ahead/)
    expect(dueByMonthDescription('all')).toMatch(/All 201 documents/)
    expect(dueByMonthDescription('drug')).toMatch(/Counting only the drug test: Drug/i)
  })
})
