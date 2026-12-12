import { describe, it, expect } from 'vitest'
import { addressCompleteness, addressTier, buildAddress, type AwolAddress } from './address-complete'

const a = (o: Partial<AwolAddress>): AwolAddress =>
  ({ address_street: null, address_barangay: null, address_city: null, address_postal_code: null, ...o })

describe('addressCompleteness', () => {
  it('mailable when street + city present', () => {
    const r = addressCompleteness(a({ address_street: '12 Main', address_city: 'QC' }))
    expect(r.mailable).toBe(true)
  })
  it('not mailable when street or city missing', () => {
    expect(addressCompleteness(a({ address_city: 'QC' })).mailable).toBe(false)
    expect(addressCompleteness(a({ address_street: '12 Main' })).mailable).toBe(false)
  })
  it('lists every missing field for the warning', () => {
    const r = addressCompleteness(a({ address_street: '12 Main', address_city: 'QC' }))
    expect(r.missing).toEqual(['address_barangay', 'address_postal_code'])
  })
})

describe('addressTier', () => {
  const base = { address_street: null, address_barangay: null, address_city: null, address_postal_code: null }
  it('blank when all four fields are empty', () => {
    expect(addressTier(base)).toBe('blank')
    expect(addressTier({ ...base, address_street: '  ' })).toBe('blank')
  })
  it('partial when some fields present but not mailable', () => {
    expect(addressTier({ ...base, address_barangay: 'Poblacion' })).toBe('partial')
    expect(addressTier({ ...base, address_street: '12 Rizal St' })).toBe('partial') // street without city
  })
  it('complete when mailable (street + city), even without barangay/postal', () => {
    expect(addressTier({ ...base, address_street: '12 Rizal St', address_city: 'Makati' })).toBe('complete')
  })
})

describe('buildAddress', () => {
  it('joins the non-blank fields with commas', () => {
    expect(buildAddress({
      address_street: '12 St', address_barangay: null,
      address_city: 'QC', address_postal_code: '1100',
    })).toBe('12 St, QC, 1100')
  })
  it('returns empty string when all fields are blank', () => {
    expect(buildAddress({
      address_street: null, address_barangay: null,
      address_city: null, address_postal_code: '',
    })).toBe('')
  })
})
