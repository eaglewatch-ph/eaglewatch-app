import { describe, expect, it } from 'vitest'
import { compareOrder, differenceFingerprint } from '../changes'
import { siteOrderStatus, type SiteStatusInput, type StatusOrder } from '../status'
import type { OrderChange, OrderLine } from '../types'
import { orderLine, orderSite } from './order-fixtures'

const order = (id: string, over: Partial<StatusOrder> = {}): StatusOrder => ({
  id, number: `PO-2026-${id}`, kind: 'app', orderDate: '2026-10-05', state: 'signed', createdAt: '2026-10-05T02:00:00+00:00',
  madeOn: '2026-10-05', peopleListed: true, signedCount: 5, signatureCount: 5, ...over,
})
const added: OrderChange = { kind: 'added', employeeId: 'e2', name: 'Sample, e2', label: 'SPV', since: null, amount: '1000.00' }
const different = { changes: [added], notes: [] }
const status = (over: Partial<SiteStatusInput>) =>
  siteOrderStatus({ today: '2026-12-30', orders: [order('0001')], difference: null, waivers: [], ...over })

// A wrong row here shows a detachment as settled when it needs an order, or the other way round.
describe('siteOrderStatus', () => {
  const waiting = order('0002', { orderDate: '2026-12-12', madeOn: '2026-12-12', state: 'waiting', signedCount: 3 })

  it.each<[string, Partial<SiteStatusInput>, Record<string, unknown>]>([
    ['no order', { orders: [] }, { status: 'none', newest: null, countsToday: null }],
    ['only a cancelled order', { orders: [order('0001', { state: 'cancelled' })] }, { status: 'none' }],
    ['signed and matching', {}, { status: 'signed', waitingDays: null }],
    ['today differs', { difference: different }, { status: 'outdated', waived: false }],
    ['waiting beside the one in force', { orders: [order('0001'), waiting] },
      { status: 'waiting', newest: expect.objectContaining({ id: '0002' }), countsToday: expect.objectContaining({ id: '0001' }), signedCount: 3, waitingDays: 18 }],
    ['newest cancelled falls back', { orders: [order('0001'), { ...waiting, state: 'cancelled' }] },
      { status: 'signed', newest: expect.objectContaining({ id: '0001' }) }],
    ['a future date does not count yet', { orders: [order('0001'), order('0002', { orderDate: '2027-01-10' })] },
      { newest: expect.objectContaining({ id: '0002' }), countsToday: expect.objectContaining({ id: '0001' }) }],
    ['a difference waved off', { difference: different, waivers: [{ orderId: '0001', fingerprint: differenceFingerprint([added]) }] },
      { status: 'signed', waived: true }],
    ['changed again after it was waved off', {
      difference: { changes: [{ ...added, amount: '1200.00' }], notes: [] },
      waivers: [{ orderId: '0001', fingerprint: differenceFingerprint([added]) }],
    }, { status: 'outdated', waived: false }],
    ['a paper without people', { orders: [order('0001', { kind: 'paper', number: null, peopleListed: false })] },
      { status: 'signed', notChecked: true }],
  ])('%s', (_, input, expected) => {
    expect(status(input)).toMatchObject(expected)
  })
})

// The fingerprint is what a waiver holds on to: too wide and a filled-in date turns the site amber again, too narrow and a
// changed amount stays waved off.
describe('differenceFingerprint', () => {
  const compare = (now: Partial<OrderLine>) =>
    compareOrder([orderSite('a', [orderLine('e1')])], [orderSite('a', [orderLine('e1', { shift: 'NS', ...now })])])[0]

  it('ignores names and dates', () => {
    const base = compare({})
    const renamed = compare({ name: 'Sample, Renamed', supervisorSince: '2020-01-01', positionSince: '2020-01-01' })
    expect(renamed.notes.map((n) => n.kind)).toEqual(['name', 'supervisorSince', 'positionSince'])
    expect(differenceFingerprint(renamed.changes)).toBe(differenceFingerprint(base.changes))
  })

  it('reacts to an amount', () => {
    expect(differenceFingerprint(compare({ amount: '1200.00' }).changes)).not.toBe(differenceFingerprint(compare({}).changes))
  })
})
