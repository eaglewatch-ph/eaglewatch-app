import { it, expect } from 'vitest'
import { excludePoolMates } from '../candidate-pool'

type Row = { id: string; detachment_id: string | null }
const row = (id: string, detachment_id: string | null): Row => ({ id, detachment_id })

it('a move within the pool is internal: the target’s pool-mates are not transfer candidates', () => {
  const out = excludePoolMates([row('a', 'm'), row('b', 'x'), row('c', null)], ['s', 'm'])
  expect(out).toEqual([row('b', 'x'), row('c', null)])
})

it('the target itself is excluded too (it is in its own pool)', () => {
  expect(excludePoolMates([row('a', 's'), row('b', 'x')], ['s'])).toEqual([row('b', 'x')])
})

it('bench guards (null detachment) are always kept, even with an empty pool list', () => {
  expect(excludePoolMates([row('a', null)], [])).toEqual([row('a', null)])
})
