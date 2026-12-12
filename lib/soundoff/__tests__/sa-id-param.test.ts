import { describe, it, expect } from 'vitest'
import { parseSaIdParam } from '../sa-id-param'

describe('parseSaIdParam', () => {
  const ID = 'abcdef12-3456-4789-8abc-def012345678'

  it('accepts a lowercase uuid unchanged', () => {
    expect(parseSaIdParam(ID)).toBe(ID)
  })

  it('normalises an uppercase / mixed-case uuid to lowercase (the DB returns lowercase)', () => {
    expect(parseSaIdParam(ID.toUpperCase())).toBe(ID)
    expect(parseSaIdParam('ABCDEF12-3456-4789-8abc-def012345678')).toBe(ID)
  })

  it.each([['garbage', 'nope'], ['empty', ''], ['array', [ID, ID]], ['undefined', undefined]])(
    'ignores %s',
    (_n, raw) => {
      expect(parseSaIdParam(raw)).toBeUndefined()
    },
  )
})
