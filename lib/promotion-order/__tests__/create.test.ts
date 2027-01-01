import { describe, expect, it, vi } from 'vitest'
import type { OrderFacts } from '../facts'
import { factLine, factSite } from './order-fixtures'

const sites = [
  factSite('a', [factLine('a', 'e1', { position: 'Detachment Commander', label: 'DC', recorded: '3500.00', client: '3500.00' }), factLine('a', 'e2')]),
  factSite('b', [factLine('b', 'e1', { position: 'Detachment Commander', label: 'DC', recorded: '4000.00', client: '4000.00' })]),
]
const facts: OrderFacts = { sites, standardFor: () => 'Pro-Rated', comparisonDayFor: () => '2026-12-30' }
/** The orders already on record. */
const onRecord = vi.hoisted(() => [] as unknown[])
vi.mock('../facts', () => ({ loadOrderFacts: async () => facts }))
vi.mock('../signatories', () => ({ loadSignatories: async () => [{ roleLabel: 'Approved By', name: 'A. Sample', title: 'President' }] }))
vi.mock('../records', async (original) => ({
  ...(await original<typeof import('../records')>()),
  loadSiteOrders: async () => ({ orders: onRecord, waivers: [] }),
}))

import { buildDrafts, toCreatePayload } from '../create'
import { sheetFor } from '../pdf/layouts'
import PromotionOrderSheetV1 from '../pdf/PromotionOrderSheetV1'
import { toSavedOrder } from '../records'
import { sheetData } from '../sheet'

/** The payload as the database hands it back: numbers as text, sites, lines and signature lines embedded. */
function stored(payload: ReturnType<typeof toCreatePayload>[number]) {
  return toSavedOrder({
    ...payload, id: 'o1', kind: 'app', order_number: 'PO-2026-0001', state: 'waiting',
    promotion_order_sites: payload.sites.map((s, i) => ({
      ...s, site_no: i + 1,
      promotion_order_lines: s.lines.map((l) => ({ ...l, client_amount: l.client_amount === null ? null : String(l.client_amount) })),
    })),
    promotion_order_signatures: payload.signatures.map((g, i) => ({ ...g, slot_no: i + 1, signed_on: null })),
  })
}

describe('a saved order', () => {
  // A field lost between the draft, the request and the stored rows would print a sheet other than the one that was saved.
  it('prints the lines the draft showed, from its stored rows alone', async () => {
    const set = await buildDrafts({}, [{ siteIds: ['a', 'b'] }], '2026-12-30', '2026-12-30')
    const [draft] = set.orders
    const saved = stored(toCreatePayload(set)[0])
    expect(draft.printed).toHaveLength(3)
    // Today's people and amounts change after the save.
    sites[0].lines.length = 0
    const data = sheetData(saved)
    expect(data.lines).toEqual(draft.printed)
    expect(data.header).toEqual(draft.header)
    expect(data.number).toBe('PO-2026-0001')
  })

  // An old order drawn with a newer layout would no longer match its signed paper.
  it('prints with the layout it was saved with, and with no other', () => {
    expect(sheetFor(1)).toBe(PromotionOrderSheetV1)
    expect(() => sheetFor(2)).toThrow('layout')
  })
})

describe('what changed on a joint order', () => {
  // The cover sheet the officers sign would say "No change" over people it puts on an order for the first time.
  it('lists the people of a site making its first order, and says nothing when a site cannot be compared', async () => {
    facts.sites = [factSite('c', [factLine('c', 'e3')]), factSite('d', [factLine('d', 'e4')])]
    const draft = async (ids: string[]) => (await buildDrafts({}, [{ siteIds: ids }], '2026-12-30', '2026-12-30'))
    onRecord.splice(0, onRecord.length, stored(toCreatePayload(await draft(['c']))[0]))

    expect((await draft(['c', 'd'])).orders[0].changes).toEqual([expect.objectContaining({ kind: 'added', employeeId: 'e4' })])

    const paper = { ...stored(toCreatePayload(await draft(['d']))[0]), id: 'p1', kind: 'paper', peopleListed: false }
    onRecord.push({ ...paper, sites: paper.sites.map((s) => ({ ...s, lines: [] })) })
    expect((await draft(['c', 'd'])).orders[0].changes).toBeNull()
  })
})
