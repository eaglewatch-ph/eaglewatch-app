import { describe, it, expect } from 'vitest'
import { darGroupLabel } from '../list-dar-rows'

const names = new Map([['ps:3', 'Iloilo']])
describe('darGroupLabel', () => {
  it('labels only gapless clients', () => {
    expect(darGroupLabel({ client_gapless: true, client_id: 'ps', store_group: 3 }, names)).toBe('Group 3 · Iloilo')
    expect(darGroupLabel({ client_gapless: true, client_id: 'ps', store_group: 4 }, names)).toBe('Group 4')
    expect(darGroupLabel({ client_gapless: false, client_id: 'x', store_group: 4 }, names)).toBeNull()
    expect(darGroupLabel({ client_gapless: true, client_id: 'ps', store_group: null }, names)).toBeNull()
  })
})
