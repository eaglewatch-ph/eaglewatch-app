import { describe, it, expect } from 'vitest'
import { printDocumentLinks } from '@/lib/detachments/print-links'

describe('printDocumentLinks', () => {
  it('always offers the promotion order and the 201 chase list', () => {
    const links = printDocumentLinks('d1', [], null, true)
    expect(links.map((l) => l.key)).toEqual(['promotion-order', 'chase-list'])
    expect(links[0].href).toBe('/dashboard/admin/materials/promotion-order/site/d1')
    expect(links[1].href).toBe('/dashboard/admin/deployment/expiring-files/detachment/d1/pdf')
    expect(links[1].label).toBe('201 chase list (PDF)')
  })
  it('offers one order over this site and the others under the same commander, with their number', () => {
    const links = printDocumentLinks('d1', ['d2', 'd3'], 'Acme DC', true)
    const cluster = links.find((l) => l.key === 'cluster')!
    expect(cluster.label).toBe('Promotion Order for 3 sites')
    expect(cluster.href).toBe('/dashboard/admin/materials/promotion-order/make?sites=d1,d2,d3')
    expect(cluster.title).toBe('One order for this site plus 2 other sites under Acme DC')
  })
  it('singular sibling, unnamed DC', () => {
    const cluster = printDocumentLinks('d1', ['d2'], null, true).find((l) => l.key === 'cluster')!
    expect(cluster.title).toBe('One order for this site plus 1 other site under the same DC')
  })
  // A viewer without Materials would be sent to a page that turns them away.
  it('leads a viewer without Materials to the Supervisors tab and offers no order to make', () => {
    const links = printDocumentLinks('d1', ['d2'], 'Acme DC', false)
    expect(links.map((l) => l.key)).toEqual(['promotion-order', 'chase-list'])
    expect(links[0].href).toBe('/dashboard/admin/clients/detachments/d1?tab=supervisors')
  })
})
