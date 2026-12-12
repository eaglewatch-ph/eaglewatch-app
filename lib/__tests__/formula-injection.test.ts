import { describe, it, expect } from 'vitest'
import { neutralizeFormulaInjection } from '@/lib/formula-injection'

describe('neutralizeFormulaInjection', () => {
  it('prefixes a quote for each leading injection vector', () => {
    expect(neutralizeFormulaInjection('=1+1')).toBe("'=1+1")
    expect(neutralizeFormulaInjection('=SUM(A1)')).toBe("'=SUM(A1)")
    expect(neutralizeFormulaInjection('+cmd')).toBe("'+cmd")
    expect(neutralizeFormulaInjection('-2+3')).toBe("'-2+3")
    expect(neutralizeFormulaInjection('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(neutralizeFormulaInjection('@cmd')).toBe("'@cmd")
    expect(neutralizeFormulaInjection('\tdanger')).toBe("'\tdanger")
    expect(neutralizeFormulaInjection('\rdanger')).toBe("'\rdanger")
  })

  it('neutralizes phone numbers and negatives (no carve-outs)', () => {
    expect(neutralizeFormulaInjection('+639171234567')).toBe("'+639171234567")
    expect(neutralizeFormulaInjection('+1')).toBe("'+1")
    expect(neutralizeFormulaInjection('-5')).toBe("'-5")
    expect(neutralizeFormulaInjection('-1')).toBe("'-1")
  })

  it('only triggers on the LEADING character', () => {
    expect(neutralizeFormulaInjection('a=b')).toBe('a=b')
    expect(neutralizeFormulaInjection('SG - Alpha')).toBe('SG - Alpha')
  })

  it('passes through safe values unchanged', () => {
    for (const ok of ['abc', '5', 'Hello', 'John Doe', 'SG Alpha', '123 Main St']) {
      expect(neutralizeFormulaInjection(ok)).toBe(ok)
    }
  })

  it('leaves an empty string unchanged', () => {
    expect(neutralizeFormulaInjection('')).toBe('')
  })
})
