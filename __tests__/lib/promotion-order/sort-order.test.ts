import { describe, it, expect } from 'vitest'
import { sortByPromotionOrder } from '@/lib/promotion-order/format-pure'

describe('sortByPromotionOrder — rank first, then surname within a position', () => {
  it('keeps the rank order and alphabetises same-label rows by name (Store 126 shape)', () => {
    const rows = [
      { label: 'Mall', name: 'Lebara, Dibazu M.' },
      { label: 'Complex', name: 'Yagu Gufovo, Mipuce L.' },
      { label: 'SIC Reliever', name: 'Zuzuba, Lefogu P.' },
      { label: 'DC', name: 'Foyazu, Diyafo E.' },
      { label: 'Mall', name: 'Bati Difo, Kamigu' },
      { label: 'Complex', name: 'Nomidi, Kavo Joseph C.' },
      { label: 'SIC Reliever', name: 'Voseka, Mibazu Miguel F.' },
      { label: 'ADC', name: 'Sezudi, Ceka Anthony A.' },
    ]
    expect(sortByPromotionOrder(rows).map((r) => `${r.label}|${r.name}`)).toEqual([
      'DC|Foyazu, Diyafo E.',
      'ADC|Sezudi, Ceka Anthony A.',
      'SIC Reliever|Voseka, Mibazu Miguel F.',
      'SIC Reliever|Zuzuba, Lefogu P.',
      'Complex|Nomidi, Kavo Joseph C.',
      'Complex|Yagu Gufovo, Mipuce L.',
      'Mall|Bati Difo, Kamigu',
      'Mall|Lebara, Dibazu M.',
    ])
  })
  it('ignores case when comparing names', () => {
    const rows = [{ label: 'SPV', name: 'del rosario, M.' }, { label: 'SPV', name: 'Abrenko, H.' }]
    expect(sortByPromotionOrder(rows).map((r) => r.name)).toEqual(['Abrenko, H.', 'del rosario, M.'])
  })
  it('does not mutate the input', () => {
    const rows = [{ label: 'SPV', name: 'B' }, { label: 'DC', name: 'A' }]
    sortByPromotionOrder(rows)
    expect(rows.map((r) => r.label)).toEqual(['SPV', 'DC'])
  })
})
