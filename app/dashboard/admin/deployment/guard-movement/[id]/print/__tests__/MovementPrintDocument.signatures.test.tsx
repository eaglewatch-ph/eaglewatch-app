// @vitest-environment jsdom
// The Assignment Order print runs in the browser, which cannot read the private `signatures` bucket: the Prepared By /
// Approved By lines and the page-2 DDO signatories are drawn ONLY from the data URLs the server resolved.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: { src: string; alt: string }) => <img src={p.src} alt={p.alt} />,
}))

import { MovementPrintDocument } from '../MovementPrintDocument'
import { printProps } from './print-fixture'
import { signatureKey } from '@/lib/signatures/slots'

afterEach(cleanup)

const PREPARER_REF = '/signatures/sample.png' // legacy path, resolved server-side to legacy/ao-preparer.png
const APPROVER_REF = 'sig:ao-approver/a.png'
const PREPARER_URL = 'data:image/jpeg;base64,PREPARER'
const APPROVER_URL = 'data:image/jpeg;base64,APPROVER'

const withSignatures = () => printProps({
  preparedBy: { full_name: 'Prep Are', position: 'Deployment Officer', signature_url: PREPARER_REF },
  approvedBy: { full_name: 'App Rove', position: 'Deployment Manager', signature_url: APPROVER_REF },
})
const IMAGES = {
  [signatureKey('ao-preparer', PREPARER_REF)]: PREPARER_URL,
  [signatureKey('ao-approver', APPROVER_REF)]: APPROVER_URL,
}
const srcs = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLImageElement>('img.sig-img')).map((i) => i.getAttribute('src'))

describe('MovementPrintDocument signatures', () => {
  it('draws Prepared By and Approved By from the resolved data URLs on both copies', () => {
    const { container } = render(<MovementPrintDocument {...withSignatures()} ddo={null} signatureImages={IMAGES} />)
    expect(srcs(container)).toEqual([PREPARER_URL, APPROVER_URL, PREPARER_URL, APPROVER_URL])
    expect(container.querySelectorAll('.sig-img-wrap.empty')).toHaveLength(2) // only the two "Received By" boxes
  })

  it('the preparer and the approver are separate roles: one ref used for both resolves per role', () => {
    const same = '/signatures/shared.png'
    const props = printProps({
      ddo: null,
      preparedBy: { full_name: 'P', position: 'X', signature_url: same },
      approvedBy: { full_name: 'A', position: 'Y', signature_url: same },
    })
    const { container } = render(
      <MovementPrintDocument
        {...props}
        signatureImages={{ [signatureKey('ao-preparer', same)]: PREPARER_URL, [signatureKey('ao-approver', same)]: APPROVER_URL }}
      />,
    )
    expect(srcs(container).slice(0, 2)).toEqual([PREPARER_URL, APPROVER_URL])
  })

  it('an unresolved ref draws NO image (never the stored path) and leaves the box empty', () => {
    const { container } = render(<MovementPrintDocument {...withSignatures()} ddo={null} signatureImages={{}} />)
    expect(srcs(container)).toEqual([])
    expect(container.querySelectorAll('img[src^="/signatures"], img[src^="sig:"]')).toHaveLength(0)
    expect(container.querySelectorAll('.sig-img-wrap.empty')).toHaveLength(6)
  })

  it('page 2 (DDO) draws its signatories from the same map', () => {
    const base = printProps()
    const ddo = {
      ...base.ddo!,
      presidentSignatureUrl: 'sig:ddo-president/p.png',
      opsManagerSignatureUrl: '/ddo/sample-signature.png',
      custodianSignatureUrl: 'sig:ddo-custodian/c.png',
      adminOfficerSignatureUrl: 'sig:ddo-admin-officer/a.png',
      showAdminOfficer: false,
    }
    const { container } = render(
      <MovementPrintDocument
        {...base}
        ddo={ddo}
        signatureImages={{
          [signatureKey('ddo-president', 'sig:ddo-president/p.png')]: 'data:image/jpeg;base64,P',
          [signatureKey('ddo-ops-manager', '/ddo/sample-signature.png')]: 'data:image/jpeg;base64,O',
          [signatureKey('ddo-custodian', 'sig:ddo-custodian/c.png')]: 'data:image/jpeg;base64,C',
          [signatureKey('ddo-admin-officer', 'sig:ddo-admin-officer/a.png')]: 'data:image/jpeg;base64,A',
        }}
      />,
    )
    // the fixture has no Prepared By / Approved By image, so these are the page-2 images only
    expect(srcs(container)).toEqual([
      'data:image/jpeg;base64,P', 'data:image/jpeg;base64,O', 'data:image/jpeg;base64,C',
    ])
  })
})
