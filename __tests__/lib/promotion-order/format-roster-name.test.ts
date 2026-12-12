import { describe, it, expect } from 'vitest'
import { formatRosterName } from '@/lib/promotion-order/format-pure'

describe('formatRosterName — sortable "Last, First M." for the Promotion Order roster', () => {
  it('prefers the stored "Last, First M." full_name, keeping the middle initial', () => {
    expect(formatRosterName({ first_name: 'Diyafo', last_name: 'Foyazu', full_name: 'Foyazu, Diyafo E.' })).toBe('Foyazu, Diyafo E.')
    expect(formatRosterName({ first_name: 'Kamigu', last_name: 'Bati Difo', full_name: 'Bati Difo, Kamigu' })).toBe('Bati Difo, Kamigu')
  })
  it('collapses stray whitespace in the stored name', () => {
    expect(formatRosterName({ full_name: '  Sezudi,  Ceka Anthony A. ' })).toBe('Sezudi, Ceka Anthony A.')
  })
  it('falls back to the first/last columns when full_name is not in "Last, First" form', () => {
    expect(formatRosterName({ first_name: 'Ceka Anthony', last_name: 'Sezudi', full_name: 'Ceka Anthony Sezudi' })).toBe('Sezudi, Ceka Anthony')
    expect(formatRosterName({ first_name: 'Kamigu', last_name: 'Bati Difo' })).toBe('Bati Difo, Kamigu')
  })
  it('flips a natural "First Last" full_name as a last resort', () => {
    expect(formatRosterName({ full_name: 'Dibazu  Lebara' })).toBe('Lebara, Dibazu')
  })
  it('returns a single-word name as-is', () => {
    expect(formatRosterName({ full_name: 'Madonna' })).toBe('Madonna')
  })
  it('empty in → empty out', () => {
    expect(formatRosterName({})).toBe('')
    expect(formatRosterName({ first_name: ' ', last_name: '', full_name: '' })).toBe('')
  })
})
