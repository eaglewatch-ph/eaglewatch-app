import { describe, it, expect } from 'vitest'
import { resolveLetterAddress } from './letter-generate'

const employee = (overrides: Partial<{
  address_street: string | null
  address_barangay: string | null
  address_city: string | null
  address_postal_code: string | null
}> = {}) => ({
  id: 'emp-1',
  guard_code: 'G-001',
  full_name: 'Juan Dela Cruz',
  address_street: null,
  address_barangay: null,
  address_city: null,
  address_postal_code: null,
  ...overrides,
})

describe('resolveLetterAddress — fresh generation (useStored=false)', () => {
  it('succeeds when street and city are both present', () => {
    const result = resolveLetterAddress(
      employee({ address_street: '123 Rizal St', address_city: 'Quezon City' }),
      null,
      false,
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.address).toContain('Quezon City')
  })

  it('fails (partial) when only barangay and postal code are present (street/city missing)', () => {
    const result = resolveLetterAddress(
      employee({ address_barangay: 'Brgy. Uno', address_postal_code: '1100' }),
      null,
      false,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('Partial mailing address')
      expect(result.error).toContain('G-001')
      expect(result.partialAddress).toBe(true)
    }
  })

  it('fails (partial) when street is present but city is missing', () => {
    const result = resolveLetterAddress(
      employee({ address_street: '123 Rizal St' }),
      null,
      false,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.partialAddress).toBe(true)
  })

  it('fails (partial) when city is present but street is missing', () => {
    const result = resolveLetterAddress(
      employee({ address_city: 'Quezon City' }),
      null,
      false,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.partialAddress).toBe(true)
  })

  it('fails (no partialAddress flag) when all 4 fields are blank', () => {
    const result = resolveLetterAddress(employee(), null, false)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('No mailing address on file')
      expect(result.partialAddress).toBeUndefined()
    }
  })

  it('ignores any address_snapshot arg — always uses live data on this path', () => {
    const result = resolveLetterAddress(
      employee({ address_street: '123 Rizal St', address_city: 'Quezon City' }),
      'some stale stored value',
      false,
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.address).not.toBe('some stale stored value')
  })

  describe('allowPartialAddress = true', () => {
    it('succeeds and joins the partial fields when only barangay + postal are present', () => {
      const result = resolveLetterAddress(
        employee({ address_barangay: 'Brgy. Uno', address_postal_code: '1100' }),
        null,
        false,
        true,
      )
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.address).toContain('Brgy. Uno')
        expect(result.address).toContain('1100')
      }
    })

    it('still fails when all 4 fields are blank — no override possible (nothing to print)', () => {
      const result = resolveLetterAddress(employee(), null, false, true)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('No mailing address on file')
        expect(result.partialAddress).toBeUndefined()
      }
    })

    it('still succeeds (unaffected) when the address is fully mailable', () => {
      const result = resolveLetterAddress(
        employee({ address_street: '123 Rizal St', address_city: 'Quezon City' }),
        null,
        false,
        true,
      )
      expect(result.ok).toBe(true)
    })
  })
})

describe('resolveLetterAddress — regenerate from stored snapshot (useStored=true)', () => {
  it('succeeds and returns the snapshot verbatim when one exists', () => {
    const result = resolveLetterAddress(employee(), '123 Rizal St, Quezon City', true)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.address).toBe('123 Rizal St, Quezon City')
  })

  it('hard-fails (does not fall back to live address) when snapshot is null', () => {
    const result = resolveLetterAddress(
      employee({ address_street: '123 Rizal St', address_city: 'Quezon City' }),
      null,
      true,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('No stored address snapshot')
  })

  it('hard-fails when snapshot is an empty/whitespace string', () => {
    const result = resolveLetterAddress(employee(), '   ', true)
    expect(result.ok).toBe(false)
  })

  it('allowPartialAddress is ignored on this path — a missing snapshot still hard-fails', () => {
    const result = resolveLetterAddress(
      employee({ address_barangay: 'Brgy. Uno' }),
      null,
      true,
      true,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('No stored address snapshot')
  })
})
