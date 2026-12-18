import { describe, expect, it } from 'vitest'
import { DOC201_CLINIC_KEYS } from './chase-routes'
import { DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, DOC201_MEDICAL_KEYS } from './expiry'
import {
  DOC201_FILTER_VIEWS, DOC201_OVERVIEW_DOC_ORDER, doc201FilterViewOption, filterViewForSelection, filterViewSelection, parseDoc201FilterView,
  selectionFromStoredView,
} from './doc-filter-views'
import { sliceExpiredHistory, shapeExpiredHistory } from './expired-history'

describe('DOC201_FILTER_VIEWS', () => {
  it('lists the seven chips in the agreed order', () => {
    expect(DOC201_FILTER_VIEWS.map((v) => [v.id, v.label])).toEqual([
      ['all', 'All docs'],
      ['lesc', 'License (LESC)'],
      ['training', 'Training cert'],
      ['clearances', 'NBI, Police, Barangay'],
      ['clinic', 'Clinic docs'],
      ['neuro', 'Neuro'],
      ['drug', 'Drug test'],
    ])
  })

  it('maps each view to its keys', () => {
    const keys = Object.fromEntries(DOC201_FILTER_VIEWS.map((v) => [v.id, v.keys]))
    expect(keys.all).toBeNull()
    expect(keys.lesc).toEqual(['lesc'])
    expect(keys.training).toEqual(['training_sbr'])
    expect(keys.clearances).toEqual(['nbi_clearance', 'police_clearance', 'barangay_clearance'])
    expect(keys.clinic).toBe(DOC201_MEDICAL_KEYS)
    expect(keys.neuro).toEqual(['neuro_psych'])
    expect(keys.drug).toEqual(['drug_test'])
  })

  it('names the counted documents in every narrowed tooltip and keeps -clinic as the clinic CSV suffix', () => {
    expect(doc201FilterViewOption('clearances').title).toContain('NBI')
    expect(doc201FilterViewOption('training').title).toBe('Count only the license training certificate: ' + DOC201_GRID_SHORT_LABELS.training_sbr)
    expect(doc201FilterViewOption('training').csvSuffix).toBe('-training')
    expect(doc201FilterViewOption('clinic').csvSuffix).toBe('-clinic')
    expect(doc201FilterViewOption('all').csvSuffix).toBe('')
  })

  // Catches: a tracked document counted only under "All docs", so the narrowed chips do not add up to it.
  it('the narrowed chips together cover every Overview document exactly once', () => {
    const narrowed = DOC201_FILTER_VIEWS.flatMap((v) => v.keys ?? [])
    expect(new Set(narrowed)).toEqual(new Set(DOC201_OVERVIEW_DOC_ORDER))
    expect(narrowed).toHaveLength(new Set(narrowed).size)
  })
})

describe('Clinic docs = the clinic medical documents (APE + Chest PA)', () => {
  it('counts exactly APE and Chest PA, with the owner\'s tooltip, and keeps its label and CSV suffix', () => {
    const clinic = doc201FilterViewOption('clinic')
    expect(clinic.keys).toEqual(['medical_cert', 'chest_xray'])
    expect(clinic.title).toBe('Count only the clinic medical documents: APE, Chest PA')
    expect(clinic.label).toBe('Clinic docs')
    expect(clinic.csvSuffix).toBe('-clinic')
  })

  it('leaves the four-document clinic VISIT route (chase sheets, planner) untouched', () => {
    expect([...DOC201_CLINIC_KEYS].sort()).toEqual(['chest_xray', 'drug_test', 'medical_cert', 'neuro_psych'])
    expect(doc201FilterViewOption('clinic').keys).not.toBe(DOC201_CLINIC_KEYS)
  })

  it('a remembered view "clinic" (ef-ranked-type-view) resolves to the two-document selection', () => {
    const sel = selectionFromStoredView('clinic')
    expect(sel).toEqual(filterViewSelection('clinic'))
    expect(sel.other).toBe(false)
    expect([...sel.keys].sort()).toEqual(['chest_xray', 'medical_cert'])
    expect(sel.keys).toHaveLength(2)
    expect(filterViewForSelection(sel)).toBe('clinic')
  })

  it('the monthly history follows: the Clinic docs slice sums only APE + Chest PA', () => {
    const data = shapeExpiredHistory(
      [
        { month: '2026-07', doc_key: 'medical_cert', expired_count: 10 },
        { month: '2026-07', doc_key: 'chest_xray', expired_count: 4 },
        { month: '2026-07', doc_key: 'neuro_psych', expired_count: 6 },
        { month: '2026-07', doc_key: 'drug_test', expired_count: 7 },
      ],
      '2026-07-01',
      '2026-07-25',
    )
    const sliced = sliceExpiredHistory(data, doc201FilterViewOption('clinic').keys)
    expect(sliced.rows.map((r) => r.docKey)).toEqual(['medical_cert', 'chest_xray'])
    expect(sliced.totals).toEqual([14])
  })
})

describe('parseDoc201FilterView', () => {
  it.each(['all', 'lesc', 'training', 'clearances', 'clinic', 'neuro', 'drug'] as const)('accepts %s', (v) => {
    expect(parseDoc201FilterView(v)).toBe(v)
  })
  it.each([undefined, '', 'bogus', 'CLINIC', 'med'])('falls back to all for %s', (v) => {
    expect(parseDoc201FilterView(v)).toBe('all')
  })
})

describe('DOC201_OVERVIEW_DOC_ORDER', () => {
  it('is the owner order', () => {
    expect([...DOC201_OVERVIEW_DOC_ORDER]).toEqual([
      'lesc', 'training_sbr', 'nbi_clearance', 'police_clearance', 'barangay_clearance',
      'medical_cert', 'chest_xray', 'neuro_psych', 'drug_test',
    ])
  })
  it('contains every grid key exactly once', () => {
    expect([...DOC201_OVERVIEW_DOC_ORDER].sort()).toEqual([...DOC201_GRID_KEYS].sort())
    expect(new Set(DOC201_OVERVIEW_DOC_ORDER).size).toBe(DOC201_GRID_KEYS.length)
  })
})
