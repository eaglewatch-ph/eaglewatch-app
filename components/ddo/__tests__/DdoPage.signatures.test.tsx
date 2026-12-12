// @vitest-environment jsdom
// The DDO HTML print runs in the browser, which cannot read the private `signatures` bucket: <DdoPage> draws a
// signature ONLY from the data URLs the server resolved (signatureImages), never from the stored ref.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('view=1') }))

import DdoPage from '../DdoPage'
import BulkDdoPrintView from '@/app/dashboard/admin/clients/detachments/[id]/ddo/print/BulkDdoPrintView'
import CombinedDdoPrintView from '@/app/dashboard/admin/materials/duty-detail-order/print/CombinedDdoPrintView'
import { signatureKey } from '@/lib/signatures/slots'
import type { DdoPageData } from '@/lib/ddo/types'

afterEach(cleanup)

const REFS = {
  president: 'sig:ddo-president/p.png',
  ops: '/ddo/sample-signature.png', // legacy path
  custodian: 'sig:ddo-custodian/c.png',
  admin: 'sig:ddo-admin-officer/a.png',
}
const URLS = {
  president: 'data:image/jpeg;base64,PRESIDENT',
  ops: 'data:image/jpeg;base64,OPS',
  custodian: 'data:image/jpeg;base64,CUSTODIAN',
  admin: 'data:image/jpeg;base64,ADMIN',
}
const IMAGES = {
  [signatureKey('ddo-president', REFS.president)]: URLS.president,
  [signatureKey('ddo-ops-manager', REFS.ops)]: URLS.ops,
  [signatureKey('ddo-custodian', REFS.custodian)]: URLS.custodian,
  [signatureKey('ddo-admin-officer', REFS.admin)]: URLS.admin,
}

const page = (over: Partial<DdoPageData> = {}): DdoPageData => ({
  agencyEmail: 'a@b.c', ddoNo: 'DDO-1', dateLong: 'October 09, 2026', durationLabel: 'Oct 9 to Oct 10',
  place: 'Store One', shiftLabel: 'Day Shift',
  signatories: {
    presidentName: 'Pres', presidentTitle: 'President', presidentSignatureUrl: REFS.president,
    opsManagerName: 'Ops', opsManagerTitle: 'Operations Manager', opsManagerSignatureUrl: REFS.ops,
    custodianName: 'Cus', custodianTitle: 'Custodian', custodianSignatureUrl: REFS.custodian,
    adminOfficerName: 'Adm', adminOfficerTitle: 'Admin Officer', adminOfficerSignatureUrl: REFS.admin,
  },
  rows: [{ name: 'Guard One', designation: 'Guard', firearm: { kind: '—', makeCal: '—', serial: '—', validity: '—' } }],
  ...over,
})

const sigSrcs = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLImageElement>('img.sig-img')).map((i) => i.getAttribute('src'))

describe('<DdoPage> signatures', () => {
  it('draws each signatory from the server-resolved data URL, in order', () => {
    const { container } = render(<DdoPage data={page()} signatureImages={IMAGES} />)
    expect(sigSrcs(container)).toEqual([URLS.president, URLS.ops, URLS.custodian, URLS.admin])
  })

  it('NEVER puts a stored ref (sig: or a legacy public path) in an <img src>', () => {
    const { container } = render(<DdoPage data={page()} signatureImages={{}} />)
    expect(sigSrcs(container)).toEqual([])
    const srcs = Array.from(container.querySelectorAll('img')).map((i) => i.getAttribute('src'))
    expect(srcs).toEqual(['/ddo/banner.png']) // only the bundled letterhead
  })

  it('an image resolved for another ROLE is not borrowed (the map is keyed by slot + ref)', () => {
    const swapped = { [signatureKey('ddo-custodian', REFS.president)]: URLS.president }
    const { container } = render(<DdoPage data={page()} signatureImages={swapped} />)
    expect(sigSrcs(container)).toEqual([])
  })

  it('a hidden additional signatory prints no image; the blank-ref one prints a blank line', () => {
    const { container } = render(
      <DdoPage
        data={page({ showCustodian: false, signatories: { ...page().signatories, adminOfficerSignatureUrl: '' } })}
        signatureImages={IMAGES}
      />,
    )
    expect(sigSrcs(container)).toEqual([URLS.president, URLS.ops])
    expect(container.querySelectorAll('.ddo-sign')).toHaveLength(3) // president, ops, admin officer (blank)
  })
})

describe('DDO print views pass the one resolved map down to every page', () => {
  it('BulkDdoPrintView (one detachment DDO, paginated)', () => {
    const { container } = render(<BulkDdoPrintView pages={[page(), page()]} signatureImages={IMAGES} voidLabel={null} />)
    expect(sigSrcs(container)).toEqual([...Object.values(URLS), ...Object.values(URLS)])
  })

  it('CombinedDdoPrintView (several DDOs; also the supervisors portal)', () => {
    const { container } = render(
      <CombinedDdoPrintView
        groups={[{ pages: [page()], voidLabel: null }, { pages: [page({ showAdminOfficer: false })], voidLabel: 'VOIDED' }]}
        signatureImages={IMAGES}
      />,
    )
    expect(sigSrcs(container)).toEqual([...Object.values(URLS), URLS.president, URLS.ops, URLS.custodian])
  })
})
