import { it, expect } from 'vitest'
import { rosterSlots } from './sizing'
import type { NeedResult } from '@/lib/placement/need'

const need = (regularGap: number, relieverGap: number): NeedResult =>
  ({ need: regularGap + relieverGap, regularGap, relieverGap, source: 'live' } as NeedResult)

it('slots = full roster for a fresh site', () => {
  expect(rosterSlots(need(35, 8))).toEqual({ total: 43, regulars: 35, relievers: 8, buffer: 22 })
})
it('buffer floors at 5', () => {
  expect(rosterSlots(need(2, 0)).buffer).toBe(5)
})
it('fully-staffed (need 0) site still yields buffer 5 and zero slots', () => {
  expect(rosterSlots(need(0, 0))).toEqual({ total: 0, regulars: 0, relievers: 0, buffer: 5 })
})
