import { describe, it, expect, vi } from 'vitest'
import { employeeSearchOrClauses, applyEmployeeSearchFilter, isCodeShaped } from './search-filter'
import { tokenizeEmployeeSearchRaw } from '@/lib/employee-search-tokens'

describe('employeeSearchOrClauses', () => {
  it('folds accents for the name branch only (Pena finds Peña; Peña finds Pena)', () => {
    expect(employeeSearchOrClauses(['Peña'])[0]).toContain('full_name_unaccent.ilike.%Pena%')
    expect(employeeSearchOrClauses(['Peña'])[0]).toContain('guard_code.ilike.%Peña%')
    expect(employeeSearchOrClauses(['Pena'])[0]).toContain('full_name_unaccent.ilike.%Pena%')
  })
  it('adds an exact previous-code branch only for code-shaped tokens', () => {
    expect(employeeSearchOrClauses(['EW-102'])[0]).toBe(
      'full_name_unaccent.ilike.%EW-102%,guard_code.ilike.%EW-102%,previous_guard_codes.cs.{EW-102}',
    )
    expect(employeeSearchOrClauses(['Peña'])[0]).not.toContain('previous_guard_codes')
    expect(employeeSearchOrClauses(['a%b'])[0]).not.toContain('previous_guard_codes')
    expect(isCodeShaped('a b')).toBe(false)
  })
  it('finds an underscore previous code via the raw token, escaping only the ILIKE branches', () => {
    const [clause] = employeeSearchOrClauses(tokenizeEmployeeSearchRaw('OLD_123'))
    expect(clause).toBe(
      'full_name_unaccent.ilike.%OLD\\_123%,guard_code.ilike.%OLD\\_123%,previous_guard_codes.cs.{OLD_123}',
    )
  })
  it('emits one clause per token and none for a rank prefix alone', () => {
    expect(employeeSearchOrClauses(tokenizeEmployeeSearchRaw('SG Tito nene'))).toHaveLength(2)
    expect(employeeSearchOrClauses(tokenizeEmployeeSearchRaw('SG'))).toEqual([])
  })
})

describe('applyEmployeeSearchFilter (list / bulk / export membership parity)', () => {
  it('applies the same AND-ed or() calls whoever the caller is', () => {
    const calls: string[] = []
    const q: { or: (s: string) => typeof q } = { or: (s) => { calls.push(s); return q } }
    applyEmployeeSearchFilter(q, 'Zufono Digu')
    const listCalls = [...calls]
    calls.length = 0
    applyEmployeeSearchFilter(q, 'Zufono Digu')
    expect(calls).toEqual(listCalls)
    expect(calls).toHaveLength(2)
  })
  it('does nothing without a query', () => {
    const or = vi.fn()
    applyEmployeeSearchFilter({ or }, undefined)
    applyEmployeeSearchFilter({ or }, '')
    expect(or).not.toHaveBeenCalled()
  })
})
