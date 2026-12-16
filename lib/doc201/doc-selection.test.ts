import { describe, expect, it } from 'vitest'
import {
  DOC201_FULL_SELECTION, docSelectionFileSuffix, docSelectionScopeLabel, filterBringLines, isFullDocSelection,
  isMedicalSelection, makeDocSelection, parseDocSelection, presetDocSelection, sameDocSelection, selectionDocKeys,
  serializeDocSelection, toggleGridDoc, toggleOtherDocs, withDocSelectionParam,
} from './doc-selection'
import { DOC201_GRID_KEYS, DOC201_MEDICAL_KEYS, docTypesFileSuffix, docTypesScopeLabel, parseDocTypesParam } from './expiry'

const NO_DRUG = DOC201_GRID_KEYS.filter((k) => k !== 'drug_test')

describe('parseDocSelection', () => {
  it('no ?types= is every grid document plus other', () => {
    for (const raw of [null, undefined, '']) {
      const sel = parseDocSelection(raw)
      expect([...sel.keys]).toEqual([...DOC201_GRID_KEYS])
      expect(sel.other).toBe(true)
      expect(isFullDocSelection(sel)).toBe(true)
    }
  })

  it('a key list without the token carries no non-grid lines (existing preset links keep their meaning)', () => {
    const sel = parseDocSelection('medical_cert,chest_xray')
    expect([...sel.keys]).toEqual(['medical_cert', 'chest_xray'])
    expect(sel.other).toBe(false)
    expect(isMedicalSelection(sel)).toBe(true)
  })

  it('the token adds the non-grid documents; keys come back in grid order, deduped', () => {
    const sel = parseDocSelection('lesc, nbi_clearance,nbi_clearance,other')
    expect([...sel.keys]).toEqual(['nbi_clearance', 'lesc'])
    expect(sel.other).toBe(true)
  })

  it('drops unknown tokens; no usable grid key resolves to the full selection (never an empty list, never a 4xx)', () => {
    expect(parseDocSelection('bogus')).toEqual(DOC201_FULL_SELECTION)
    expect(parseDocSelection('other')).toEqual(DOC201_FULL_SELECTION)
    expect([...parseDocSelection('bogus,drug_test').keys]).toEqual(['drug_test'])
  })

  it('parseDocTypesParam keeps ignoring the token', () => {
    expect(parseDocTypesParam('drug_test,other')).toEqual(['drug_test'])
    expect(parseDocTypesParam('other')).toBeNull()
  })
})

describe('serializeDocSelection', () => {
  it('the full selection has no param', () => {
    expect(serializeDocSelection(DOC201_FULL_SELECTION)).toBeNull()
  })

  it('unticking Drug Test from All gives the other seven plus other', () => {
    const sel = toggleGridDoc(DOC201_FULL_SELECTION, 'drug_test')
    expect(serializeDocSelection(sel)).toBe(`${NO_DRUG.join(',')},other`)
    expect(sameDocSelection(parseDocSelection(serializeDocSelection(sel)), sel)).toBe(true)
  })

  it('round-trips every shape, including all eight grid documents without other', () => {
    const shapes = [
      presetDocSelection(DOC201_MEDICAL_KEYS),
      makeDocSelection(DOC201_GRID_KEYS, false),
      makeDocSelection(['nbi_clearance'], true),
      makeDocSelection(NO_DRUG, false),
    ]
    for (const sel of shapes) {
      expect(sameDocSelection(parseDocSelection(serializeDocSelection(sel)), sel)).toBe(true)
    }
  })

  it('withDocSelectionParam appends with ? or & and leaves the full selection alone', () => {
    expect(withDocSelectionParam('/x/pdf', DOC201_FULL_SELECTION)).toBe('/x/pdf')
    expect(withDocSelectionParam('/x/pdf', presetDocSelection(['lesc']))).toBe('/x/pdf?types=lesc')
    expect(withDocSelectionParam('/x/pdf?det=1', makeDocSelection(['lesc'], true))).toBe('/x/pdf?det=1&types=lesc,other')
  })
})

describe('toggles', () => {
  it('the last grid document cannot be unticked; other can always be toggled', () => {
    const one = makeDocSelection(['lesc'], false)
    expect(toggleGridDoc(one, 'lesc')).toBe(one)
    expect(toggleOtherDocs(one).other).toBe(true)
    expect(toggleOtherDocs(toggleOtherDocs(one)).other).toBe(false)
  })

  it('selectionDocKeys is null only when all eight are selected', () => {
    expect(selectionDocKeys(DOC201_FULL_SELECTION)).toBeNull()
    expect(selectionDocKeys(makeDocSelection(DOC201_GRID_KEYS, false))).toBeNull()
    expect(selectionDocKeys(makeDocSelection(NO_DRUG, true))).toEqual(NO_DRUG)
  })
})

describe('scope label and filename suffix', () => {
  it('keeps the existing wording for key-only callers', () => {
    expect(docTypesScopeLabel(null)).toBeNull()
    expect(docTypesScopeLabel([...DOC201_MEDICAL_KEYS])).toBe('Medical documents (APE, Chest PA)')
    expect(docTypesScopeLabel(['nbi_clearance', 'lesc'])).toBe('Selected documents (NBI, LESC)')
    expect(docTypesFileSuffix([...DOC201_MEDICAL_KEYS])).toBe('-medical')
    expect(docTypesFileSuffix(['nbi_clearance'])).toBe('-filtered')
  })

  it('describes custom sets including other', () => {
    expect(docSelectionScopeLabel(DOC201_FULL_SELECTION)).toBeNull()
    expect(docSelectionFileSuffix(DOC201_FULL_SELECTION)).toBe('')
    expect(docSelectionScopeLabel(presetDocSelection(DOC201_MEDICAL_KEYS))).toBe('Medical documents (APE, Chest PA)')
    expect(docSelectionFileSuffix(presetDocSelection(DOC201_MEDICAL_KEYS))).toBe('-medical')
    // Medical plus other is no longer the Medical-only preset.
    expect(docSelectionScopeLabel(makeDocSelection(DOC201_MEDICAL_KEYS, true))).toBe('Selected documents (APE, Chest PA, Other 201 documents)')
    expect(docSelectionFileSuffix(makeDocSelection(DOC201_MEDICAL_KEYS, true))).toBe('-filtered')
    expect(docSelectionScopeLabel(makeDocSelection(DOC201_GRID_KEYS, false))).toBe(
      'Selected documents (Neuro-Psych, Drug Test, NBI, Barangay, Police, APE, Chest PA, Training, LESC)',
    )
    expect(docSelectionFileSuffix(makeDocSelection(DOC201_GRID_KEYS, false))).toBe('-filtered')
    expect(docSelectionScopeLabel(makeDocSelection(NO_DRUG, true))).toContain('Other 201 documents')
  })
})

describe('Bring-original line filter', () => {
  const lines = [
    { docKey: 'drug_test', id: 1 }, { docKey: 'nbi_clearance', id: 2 }, { docKey: 'lesc', id: 3 }, { docKey: 'pagibig_mdf', id: 4 },
  ]

  it('keeps a grid line iff its key is selected and a non-grid line iff other is in effect', () => {
    const sel = makeDocSelection(['nbi_clearance', 'lesc'], false)
    expect(filterBringLines(lines, sel).map((l) => l.id)).toEqual([2, 3])
    expect(filterBringLines(lines, { ...sel, other: true }).map((l) => l.id)).toEqual([2, 3, 4])
    expect(filterBringLines(lines, DOC201_FULL_SELECTION)).toHaveLength(4)
    expect(filterBringLines(undefined, sel)).toBeUndefined()
  })
})
