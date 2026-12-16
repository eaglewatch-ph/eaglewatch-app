import { describe, it, expect } from 'vitest'
import { buildEmployeeIndexes, matchRow, type Doc201EmployeeLite } from './match'
import type { Doc201ParsedRow } from './types'

const EMP: Doc201EmployeeLite[] = [
  { id: 'e1', guardCode: '110', fullName: 'Zuvogu, Tilera G.', status: 'on_duty' },
  { id: 'e2', guardCode: '162', fullName: 'Lezuno, Fobati T.', status: 'resigned' }, // terminal
  { id: 'e3', guardCode: null,  fullName: 'Solo, Han A.', status: 'on_duty' },         // code-less, unique name
  { id: 'e4', guardCode: '900', fullName: 'Dupe, Name X.', status: 'on_duty' },
  { id: 'e5', guardCode: '901', fullName: 'Dupe, Name X.', status: 'on_duty' },        // name collision with e4
]
const idx = buildEmployeeIndexes(EMP)
const row = (p: Partial<Doc201ParsedRow>): Doc201ParsedRow => ({
  rowIndex: 1, guardCode: null, name: '', fileStatus: null, detachmentName: null,
  licenseExpiry: null,
  expiries: { neuro_psych: null, drug_test: null, nbi_clearance: null, barangay_clearance: null, police_clearance: null, medical_cert: null, chest_xray: null, training_sbr: null },
  ...p,
})

describe('matchRow', () => {
  it('matches by guard code', () => {
    expect(matchRow(row({ guardCode: '110', name: 'anything' }), idx))
      .toEqual({ kind: 'matched', employeeId: 'e1', via: 'code' })
  })
  it('skips a code-matched employee in a terminal DB status', () => {
    expect(matchRow(row({ guardCode: '162' }), idx))
      .toEqual({ kind: 'skipped_terminal', employeeId: 'e2' })
  })
  it('falls back to unique name when code is blank', () => {
    expect(matchRow(row({ guardCode: null, name: 'Solo, Han A.' }), idx))
      .toEqual({ kind: 'matched', employeeId: 'e3', via: 'name' })
  })
  it('falls back to name when the code has no DB match (stale reapplied code)', () => {
    expect(matchRow(row({ guardCode: '99999', name: 'Solo, Han A.' }), idx))
      .toEqual({ kind: 'matched', employeeId: 'e3', via: 'name' })
  })
  it('reports ambiguous_name when the name maps to >1 employee', () => {
    expect(matchRow(row({ guardCode: null, name: 'Dupe, Name X.' }), idx))
      .toEqual({ kind: 'unmatched', reason: 'ambiguous_name' })
  })
  it('reports no_match when neither code nor name resolve', () => {
    expect(matchRow(row({ guardCode: null, name: 'Ghost, N/A' }), idx))
      .toEqual({ kind: 'unmatched', reason: 'no_match' })
  })
})
