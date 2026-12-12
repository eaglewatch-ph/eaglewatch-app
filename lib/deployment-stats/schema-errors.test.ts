import { describe, it, expect } from 'vitest'
import {
  MISSING_COLUMN_CODES,
  MISSING_FUNCTION_CODES,
  MISSING_TABLE_CODES,
  errorCode,
  hasCode,
} from './schema-errors'

describe('schema-errors (D10: tell "does not exist yet" from every other failure)', () => {
  it('names both the PostgREST and the Postgres spelling of each case', () => {
    expect([...MISSING_COLUMN_CODES].sort()).toEqual(['42703', 'PGRST204'])
    expect([...MISSING_TABLE_CODES].sort()).toEqual(['42P01', 'PGRST205'])
    expect([...MISSING_FUNCTION_CODES].sort()).toEqual(['42883', 'PGRST202'])
  })

  it('reads the code off a PostgREST error object and a thrown Error carrying one', () => {
    expect(errorCode({ code: 'PGRST202', message: 'x' })).toBe('PGRST202')
    expect(errorCode(Object.assign(new Error('x'), { code: '42883' }))).toBe('42883')
    expect(errorCode(null)).toBeUndefined()
    expect(errorCode('42883')).toBeUndefined()
    expect(errorCode({ code: 42883 })).toBeUndefined()
  })

  it('matches only the listed codes — a timeout or a permission error is not "missing"', () => {
    expect(hasCode({ code: 'PGRST202' }, MISSING_FUNCTION_CODES)).toBe(true)
    expect(hasCode({ code: '42883' }, MISSING_FUNCTION_CODES)).toBe(true)
    expect(hasCode({ code: '42883' }, MISSING_TABLE_CODES)).toBe(false)
    expect(hasCode({ code: '57014' }, MISSING_FUNCTION_CODES)).toBe(false)
    expect(hasCode({ code: '42501' }, MISSING_TABLE_CODES)).toBe(false)
    expect(hasCode(undefined, MISSING_TABLE_CODES)).toBe(false)
  })
})
