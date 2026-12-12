import { describe, it, expect } from 'vitest'
import { printDocumentLinks } from '@/lib/detachments/print-links'

describe('printDocumentLinks', () => {
  it('always offers the promotion order and the 201 chase list', () => {
    const links = printDocumentLinks('d1', [], null)
    expect(links.map((l) => l.key)).toEqual(['promotion-order', 'chase-list'])
    expect(links[0].href).toBe('/dashboard/admin/clients/detachments/d1/promotion-order?print=1')
    expect(links[1].href).toBe('/dashboard/admin/deployment/expiring-files/detachment/d1/pdf')
    expect(links[1].label).toBe('201 chase list (PDF)')
  })
  it('adds "Print cluster (n)" counting this site plus its siblings', () => {
    const links = printDocumentLinks('d1', ['d2', 'd3'], 'Acme DC')
    const cluster = links.find((l) => l.key === 'cluster')!
    expect(cluster.label).toBe('Print cluster (3)')
    expect(cluster.href).toBe('/dashboard/admin/clients/detachments/d1/promotion-order?dets=d1,d2,d3&print=1')
    expect(cluster.title).toBe('Print this site plus 2 sibling sites under Acme DC on one sheet')
  })
  it('singular sibling, unnamed DC', () => {
    const cluster = printDocumentLinks('d1', ['d2'], null).find((l) => l.key === 'cluster')!
    expect(cluster.title).toBe('Print this site plus 1 sibling site under the same DC on one sheet')
  })
})
