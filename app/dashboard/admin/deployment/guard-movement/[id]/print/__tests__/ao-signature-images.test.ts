// The AO print's signatures live in a private bucket: the loader module lists what an order prints (aoSignatureEntries)
// and resolves it for one order or a whole batch (resolveAoSignatureImages), each unique image once.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'

const m = vi.hoisted(() => ({ download: vi.fn() }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ storage: { from: () => ({ download: m.download }) } }),
}))

import { aoSignatureEntries, resolveAoSignatureImages } from '../load-print-data'
import { clearSignatureMemo } from '@/lib/signatures/resolve'
import { signatureKey } from '@/lib/signatures/slots'
import { printProps } from './print-fixture'

const PREPARER = '/signatures/sample.png'
const APPROVER = 'sig:ao-approver/a.png'

const order = (over: Parameters<typeof printProps>[0] = {}) => printProps({
  preparedBy: { full_name: 'P', position: 'X', signature_url: PREPARER },
  approvedBy: { full_name: 'A', position: 'Y', signature_url: APPROVER },
  ...over,
})
const withDdo = (over: Partial<NonNullable<ReturnType<typeof printProps>['ddo']>>) => {
  const base = printProps()
  return order({ ddo: { ...base.ddo!, ...over } })
}

describe('aoSignatureEntries', () => {
  it('lists the preparer and approver with their own roles', () => {
    expect(aoSignatureEntries(order({ ddo: null }))).toEqual([
      { ref: PREPARER, slot: 'ao-preparer' },
      { ref: APPROVER, slot: 'ao-approver' },
    ])
  })

  it('leaves out a blank / null signature (the creator fallback has none)', () => {
    expect(aoSignatureEntries(printProps({ ddo: null }))).toEqual([])
  })

  it('adds the page-2 DDO signatories that are switched on, in their DDO roles', () => {
    const p = withDdo({
      presidentSignatureUrl: 'sig:ddo-president/p.png',
      opsManagerSignatureUrl: '/ddo/sample-signature.png',
      custodianSignatureUrl: 'sig:ddo-custodian/c.png',
      adminOfficerSignatureUrl: 'sig:ddo-admin-officer/d.png',
      showAdminOfficer: false,
    })
    expect(aoSignatureEntries(p)).toEqual([
      { ref: PREPARER, slot: 'ao-preparer' },
      { ref: APPROVER, slot: 'ao-approver' },
      { ref: 'sig:ddo-president/p.png', slot: 'ddo-president' },
      { ref: '/ddo/sample-signature.png', slot: 'ddo-ops-manager' },
      { ref: 'sig:ddo-custodian/c.png', slot: 'ddo-custodian' },
    ])
  })
})

describe('resolveAoSignatureImages', () => {
  beforeEach(async () => {
    clearSignatureMemo()
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).png().toBuffer()
    m.download.mockReset().mockImplementation(async () => ({ data: new Blob([new Uint8Array(png)]), error: null }))
  })

  it('a batch of orders sharing the same signatures reads each image ONCE and returns one shared map', async () => {
    const docs = Array.from({ length: 25 }, () => withDdo({ presidentSignatureUrl: 'sig:ddo-president/p.png' }))
    const images = await resolveAoSignatureImages(docs)
    expect(Object.keys(images).sort()).toEqual([
      signatureKey('ao-approver', APPROVER),
      signatureKey('ao-preparer', PREPARER),
      signatureKey('ddo-president', 'sig:ddo-president/p.png'),
    ].sort())
    expect(m.download.mock.calls.map((c) => c[0]).sort()).toEqual([
      'ao-approver/a.png', 'ddo-president/p.png', 'legacy/ao-preparer.png',
    ])
  })

  it('no orders / no signatures → empty map and no bucket read', async () => {
    expect(await resolveAoSignatureImages([])).toEqual({})
    expect(await resolveAoSignatureImages([printProps({ ddo: null })])).toEqual({})
    expect(m.download).not.toHaveBeenCalled()
  })
})
