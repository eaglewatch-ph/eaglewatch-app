import { describe, it, expect } from 'vitest'
import { formatDetachmentLocation } from '@/lib/promotion-order/format-pure'

describe('formatDetachmentLocation — one clean Location line per detachment', () => {
  it('drops an address_2 and city that restate address_1 (Store 126, prod shape)', () => {
    expect(formatDetachmentLocation([
      'Store 126, Epifanio de los Santos Ave, cor Quezon Ave, Metro Manila , Quezon City',
      'Store 126, Epifanio de los Santos Ave, cor Quezon Ave, Metro Manila',
      'Quezon City',
    ])).toBe('Store 126, Epifanio de los Santos Ave, cor Quezon Ave, Metro Manila, Quezon City')
  })
  it('keeps distinct parts in order', () => {
    expect(formatDetachmentLocation(['123 Main St', 'Brgy. Store 225', 'Marikina City']))
      .toBe('123 Main St, Brgy. Store 225, Marikina City')
  })
  it('matches repeats case- and whitespace-insensitively', () => {
    expect(formatDetachmentLocation(['Store 149 EDSA,  QUEZON CITY', 'quezon city'])).toBe('Store 149 EDSA, QUEZON CITY')
  })
  it('skips null / blank parts; all-empty in → empty out', () => {
    expect(formatDetachmentLocation(['Ayala Ave', null, '  ', 'Makati City'])).toBe('Ayala Ave, Makati City')
    expect(formatDetachmentLocation([null, undefined, ''])).toBe('')
  })
})
