import { describe, expect, it } from 'vitest'
import type { MissingByDetachment } from '@/lib/employees/missing-docs'
import { DOC201_DOC_KEYS, DOC201_GRID_KEYS, DOC201_MEDICAL_KEYS } from '../expiry'
import {
  DOC201_FULL_SELECTION, docSelectionFileSuffix, docSelectionScopeLabel, makeDocSelection, parseDocSelection, serializeDocSelection,
} from '../doc-selection'
import {
  effectiveMissingSelection, gridKeyForTypeKey, missingControlAvailability, selectMissingByDetachment, selectMissingByType, typeInSelection,
} from '../missing-selection'

const KEYS = { t_lesc: 'security_license', t_nbi: 'nbi_clearance', t_drug: 'drug_test', t_fire: 'firearms_license' }
const BY_TYPE = [
  { typeId: 't_lesc', label: 'Security License (LESC)', applicable: 10, missing: 2 },
  { typeId: 't_nbi', label: 'NBI Clearance', applicable: 10, missing: 3 },
  { typeId: 't_drug', label: 'Drug Test', applicable: 10, missing: 5 },
  { typeId: 't_fire', label: 'Firearms License', applicable: 4, missing: 1 },
]
const BY_DET: MissingByDetachment[] = [
  { detachmentId: 'a', guards: 5, missing: 8, perType: { t_lesc: 1, t_nbi: 2, t_drug: 5 } },
  { detachmentId: 'b', guards: 9, missing: 3, perType: { t_nbi: 1, t_fire: 2 } },
  { detachmentId: 'c', guards: 2, missing: 2, perType: { t_drug: 2 } },
]
const sel = (types: string) => parseDocSelection(types)

describe('missing tab document selection', () => {
  it('maps required types onto the grid vocabulary (security_license is LESC; unknown keys have no column)', () => {
    expect(gridKeyForTypeKey('security_license')).toBe('lesc')
    expect(gridKeyForTypeKey('nbi_clearance')).toBe('nbi_clearance')
    expect(gridKeyForTypeKey('firearms_license')).toBeNull()
    expect(typeInSelection('security_license', sel('lesc'))).toBe(true)
    expect(typeInSelection('security_license', sel('nbi_clearance'))).toBe(false)
    // A non-grid required type follows the `other` flag.
    expect(typeInSelection('firearms_license', sel('lesc'))).toBe(false)
    expect(typeInSelection('firearms_license', sel('lesc,other'))).toBe(true)
  })

  it('hides control rows that match no required type', () => {
    const a = missingControlAvailability(['security_license', 'nbi_clearance'])
    expect(a.hideKeys).toContain('drug_test')
    expect(a.hideKeys).not.toContain('lesc')
    expect(a.hideKeys).not.toContain('nbi_clearance')
    expect(a.hideOther).toBe(true)
    expect(missingControlAvailability(['nbi_clearance', 'firearms_license']).hideOther).toBe(false)
  })

  it('the full selection changes nothing', () => {
    expect(selectMissingByType(BY_TYPE, KEYS, DOC201_FULL_SELECTION)).toEqual(BY_TYPE)
    const r = selectMissingByDetachment(BY_DET, KEYS, DOC201_FULL_SELECTION)
    expect(r.rows).toEqual(BY_DET)
    expect(r.hidden).toBe(0)
  })

  it('unticking a document drops its type row and recounts / re-ranks the detachments, dropping those left with nothing', () => {
    const noDrug = makeDocSelection(['lesc', 'nbi_clearance'], true)
    expect(selectMissingByType(BY_TYPE, KEYS, noDrug).map((r) => r.typeId)).toEqual(['t_lesc', 't_nbi', 't_fire'])
    const r = selectMissingByDetachment(BY_DET, KEYS, noDrug)
    expect(r.rows.map((x) => [x.detachmentId, x.missing])).toEqual([['b', 3], ['a', 3]])   // tie on missing -> more guards first
    expect(r.rows[1].perType).toEqual({ t_lesc: 1, t_nbi: 2 })
    expect(r.hidden).toBe(1)                                                                // c only lacked Drug Test
  })

  it('`other` off removes the non-grid required types', () => {
    const r = selectMissingByDetachment(BY_DET, KEYS, makeDocSelection(['nbi_clearance'], false))
    expect(r.rows.map((x) => [x.detachmentId, x.missing])).toEqual([['a', 2], ['b', 1]])
  })
})

describe('effectiveMissingSelection', () => {
  // Three offered grid documents, the other five hidden, and no required type outside the grid (so Other is hidden too).
  const avail = missingControlAvailability(['security_license', 'nbi_clearance', 'drug_test'])
  const offered = DOC201_GRID_KEYS.filter((k) => !avail.hideKeys.includes(k))
  it('returns a narrowed selection UNCHANGED: hidden documents stay as the user left them and no `other` is added', () => {
    const narrowed = sel('lesc,nbi_clearance')
    const e = effectiveMissingSelection(narrowed, avail)
    expect(e).toEqual(narrowed)
    expect(e.keys).toEqual(['nbi_clearance', 'lesc'])
    expect(e.other).toBe(false)
    expect(avail.hideOther).toBe(true)
    expect(serializeDocSelection(e)).toBe('nbi_clearance,lesc')
    // A preset keeps its own suffix / scope line (the Medical preset needs both medical documents offered).
    const medical = makeDocSelection(DOC201_MEDICAL_KEYS, false)
    const all = missingControlAvailability([...DOC201_DOC_KEYS, 'security_license'])
    expect(effectiveMissingSelection(medical, all)).toEqual(medical)
    expect(docSelectionFileSuffix(effectiveMissingSelection(medical, all))).toBe('-medical')
    expect(docSelectionScopeLabel(effectiveMissingSelection(medical, all))).toMatch(/^Medical documents/)
  })
  it('keeps a hidden document that was ticked, ticked, and one that was unticked, unticked, while a real narrowing is in force', () => {
    const e = effectiveMissingSelection(makeDocSelection([avail.hideKeys[0], 'lesc'], false), avail)
    expect(e.keys).toContain(avail.hideKeys[0])
    expect(e.keys).not.toContain(avail.hideKeys[1])
  })
  it('is the full selection when every OFFERED document is ticked, whatever the hidden ones say', () => {
    expect(effectiveMissingSelection(makeDocSelection(offered, false), avail)).toEqual(DOC201_FULL_SELECTION)
    expect(effectiveMissingSelection(makeDocSelection(offered, true), avail)).toEqual(DOC201_FULL_SELECTION)
  })
  it('counts an offered Other: all offered documents without it is still a narrowing', () => {
    const withOther = missingControlAvailability(['nbi_clearance', 'firearms_license'])
    const onlyNbi = makeDocSelection(['nbi_clearance'], false)
    expect(effectiveMissingSelection(onlyNbi, withOther)).toEqual(onlyNbi)
    expect(effectiveMissingSelection(makeDocSelection(['nbi_clearance'], true), withOther)).toEqual(DOC201_FULL_SELECTION)
  })
  it('is the full selection when only hidden documents were ticked', () => {
    expect(effectiveMissingSelection(makeDocSelection([avail.hideKeys[0]], false), avail)).toEqual(DOC201_FULL_SELECTION)
  })
  it('leaves the full selection alone', () => {
    expect(effectiveMissingSelection(DOC201_FULL_SELECTION, avail)).toEqual(DOC201_FULL_SELECTION)
  })
})
